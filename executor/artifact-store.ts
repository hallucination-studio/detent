import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { isValidRepoPath } from './connectors/git.ts';
import { digest } from './seal.ts';

type TreeEntryMode = '100644' | '100755' | '120000';

export interface ArtifactRef {
  readonly sha256: string;
  readonly bytes: number;
  readonly permissionDomain: string;
  readonly binary: boolean;
}

export interface TreeDeltaEntry {
  readonly path: string;
  readonly mode: TreeEntryMode;
  readonly action: 'add' | 'modify' | 'delete';
  readonly artifact?: ArtifactRef;
  readonly symlinkTarget?: string;
}

export interface TreeDelta {
  readonly baseSha: string;
  readonly permissionDomain: string;
  readonly entries: readonly TreeDeltaEntry[];
  readonly deltaDigest: string;
}

const MAX_ARTIFACT_BYTES = 64 * 1024 * 1024;

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/**
 * Validates a Git `120000` symlink entry against safety policy:
 * - Rejects absolute paths, null bytes, backslashes, and escapes outside repository root.
 * - Allows safe relative in-repo targets.
 * - Detects cycles when existing symlink map is supplied.
 */
export function validateSymlinkTarget(
  linkPath: string,
  target: string,
  existingLinks: ReadonlyMap<string, string> = new Map(),
): void {
  if (!isValidRepoPath(linkPath)) throw Error('INVALID_REPO_PATH');
  if (!target || target.includes('\0') || target.includes('\\') || target.startsWith('/') || /^[\w]+:/.test(target)) {
    throw Error('UNSAFE_SYMLINK_TARGET');
  }
  const dir = posix.dirname(linkPath);
  const resolved = posix.normalize(dir === '.' ? target : posix.join(dir, target));
  if (!resolved || resolved === '.' || resolved.startsWith('..') || posix.isAbsolute(resolved)) {
    throw Error('SYMLINK_ESCAPE');
  }
  if (!isValidRepoPath(resolved)) throw Error('UNSAFE_SYMLINK_TARGET');
  const seen = new Set<string>([linkPath]);
  let cur = resolved;
  for (;;) {
    if (seen.has(cur)) throw Error('SYMLINK_LOOP');
    if (!existingLinks.has(cur)) break;
    seen.add(cur);
    const next = existingLinks.get(cur)!;
    const nextDir = posix.dirname(cur);
    cur = posix.normalize(nextDir === '.' ? next : posix.join(nextDir, next));
    if (cur.startsWith('..') || posix.isAbsolute(cur)) throw Error('SYMLINK_ESCAPE');
  }
}

/**
 * Content-addressed ArtifactStore replacing 64 MiB inline JSON payloads in `PreparedChange`.
 * `PreparedChange.payload` stores only `ArtifactRef` and `TreeDelta` manifests bound to a permission domain.
 */
export class ArtifactStore {
  private readonly dir: string;

  constructor(rootDir: string, private readonly maxBytes = MAX_ARTIFACT_BYTES) {
    this.dir = rootDir;
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  private blobPath(sha256: string, permissionDomain: string): string {
    if (!/^[a-f0-9]{64}$/.test(sha256)) throw Error('INVALID_ARTIFACT_DIGEST');
    const domainHash = sha256Hex(Buffer.from(permissionDomain)).slice(0, 16);
    return join(this.dir, domainHash, sha256.slice(0, 2), sha256);
  }

  put(content: Uint8Array | string, permissionDomain: string): ArtifactRef {
    const buf = typeof content === 'string' ? Buffer.from(content, 'utf8') : Buffer.from(content);
    if (buf.byteLength > this.maxBytes) throw Error('ARTIFACT_TOO_LARGE');
    const sha256 = sha256Hex(buf);
    const dest = this.blobPath(sha256, permissionDomain);
    if (!existsSync(dest)) {
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const tmp = dest + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2);
      writeFileSync(tmp, buf, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, dest);
    }
    const binary = buf.includes(0);
    return { sha256, bytes: buf.byteLength, permissionDomain, binary };
  }

  get(ref: ArtifactRef, expectedDomain: string): Buffer {
    if (ref.permissionDomain !== expectedDomain) throw Error('ARTIFACT_DOMAIN_MISMATCH');
    const dest = this.blobPath(ref.sha256, expectedDomain);
    const buf = readFileSync(dest);
    if (buf.byteLength !== ref.bytes || sha256Hex(buf) !== ref.sha256) {
      throw Error('ARTIFACT_CORRUPT');
    }
    return buf;
  }

  buildTreeDelta(baseSha: string, permissionDomain: string, rawEntries: readonly TreeDeltaEntry[]): TreeDelta {
    if (!/^[a-f0-9]{40,64}$/.test(baseSha)) throw Error('INVALID_BASE_SHA');
    const seen = new Set<string>();
    const links = new Map<string, string>();
    for (const entry of rawEntries) {
      if (!isValidRepoPath(entry.path)) throw Error('INVALID_REPO_PATH');
      if (seen.has(entry.path)) throw Error('DUPLICATE_TREE_PATH');
      seen.add(entry.path);
      if (entry.mode === '120000' && entry.action !== 'delete') {
        if (entry.symlinkTarget === undefined) throw Error('MISSING_SYMLINK_TARGET');
        links.set(entry.path, entry.symlinkTarget);
      }
    }
    for (const entry of rawEntries) {
      if (entry.mode === '120000' && entry.action !== 'delete') {
        validateSymlinkTarget(entry.path, entry.symlinkTarget!, links);
      }
      if (entry.action !== 'delete' && entry.mode !== '120000') {
        if (!entry.artifact || entry.artifact.permissionDomain !== permissionDomain) {
          throw Error('ARTIFACT_DOMAIN_MISMATCH');
        }
      }
    }
    const entries = [...rawEntries].sort((a, b) => a.path.localeCompare(b.path));
    return {
      baseSha,
      permissionDomain,
      entries,
      deltaDigest: digest({ baseSha, permissionDomain, entries }),
    };
  }

  /**
   * Produces a bounded unified text diff page for review previews.
   * Large files / binary blobs return concise summaries instead of blowing memory.
   */
  diffPage(
    before: Uint8Array | undefined,
    after: Uint8Array | undefined,
    opts: { maxLines?: number; offset?: number } = {},
  ): { binary: boolean; truncated: boolean; lines: string[]; totalLines: number } {
    const isBinary = (before?.includes(0) ?? false) || (after?.includes(0) ?? false);
    if (isBinary) {
      return { binary: true, truncated: false, lines: ['Binary files differ'], totalLines: 1 };
    }
    const oldLines = before ? Buffer.from(before).toString('utf8').split('\n') : [];
    const newLines = after ? Buffer.from(after).toString('utf8').split('\n') : [];
    const all: string[] = [];
    const maxLen = Math.max(oldLines.length, newLines.length);
    for (let i = 0; i < maxLen; i++) {
      const a = oldLines[i];
      const b = newLines[i];
      if (a === b) continue;
      if (a !== undefined) all.push(`-${i + 1}: ${a}`);
      if (b !== undefined) all.push(`+${i + 1}: ${b}`);
    }
    const offset = Math.max(0, opts.offset ?? 0);
    const maxLines = Math.max(1, opts.maxLines ?? 200);
    const slice = all.slice(offset, offset + maxLines);
    return {
      binary: false,
      truncated: offset + slice.length < all.length,
      lines: slice,
      totalLines: all.length,
    };
  }
}

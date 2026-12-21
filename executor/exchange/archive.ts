import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { commit, isValidRepoPath } from '../connectors/git.ts';
import { buildZipArchive, extractZipArchive } from '../connectors/zip.ts';

export interface PinnedGitArchiveBlob {
  readonly commitOid: string;
  readonly manifestDigest: string;
  readonly blobDigest: string;
  readonly bytes: Uint8Array;
  readonly paths: readonly string[];
}
export interface ArchiveTransformOptions {
  stripRoot?: boolean;
  prefix?: string;
  paths?: string[];
  requireFiles?: string[];
  copyTopLevelDirsToParentOf?: { entryPath: string; dirs: string[] };
  generatedAtRoot?: boolean;
  generatedFiles?: Record<string, string | Uint8Array>;
  maxExpandedBytes?: number;
}

const maxBytes = 64 * 1024 * 1024;
const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
function checked(path: string) {
  if (typeof path !== 'string' || !isValidRepoPath(path) || /^[a-z]:/i.test(path)) throw Error('UNSAFE_ARCHIVE_PATH');
  return path;
}
export function finalizeArchive(rawEntries: ReadonlyMap<string, Uint8Array>, commitOid: string,
  options: ArchiveTransformOptions = {}): PinnedGitArchiveBlob {
  commit.parse(commitOid);
  const { paths, requireFiles, copyTopLevelDirsToParentOf: copy, generatedFiles, maxExpandedBytes = maxBytes } = options;
  const prefix = options.prefix ? checked(options.prefix.replace(/\/$/, '')) + '/' : '';
  const entries = new Map<string, Uint8Array>();
  const filters = paths?.map(p => checked(p.replace(/\/$/, '')));
  for (const [path, body] of rawEntries) {
    checked(path);
    if (!filters || filters.some(f => f === path || path.startsWith(f + '/'))) entries.set(prefix + path, body);
  }
  for (const path of requireFiles ?? []) if (!entries.has(prefix + checked(path))) throw Error('MISSING_ARCHIVE_FILE');
  if (copy) {
    const parent = posix.dirname(checked(copy.entryPath));
    if (!entries.has(prefix + copy.entryPath)) throw Error('MISSING_ARCHIVE_FILE');
    for (const dir of copy.dirs) {
      const entry = checked(dir);
      const root = entry + '/';
      for (const [path, body] of rawEntries) if (path === entry || path.startsWith(root)) {
        const dest = prefix + checked(posix.join(parent, path));
        if (!entries.has(dest)) entries.set(dest, body);
      }
    }
  }
  for (const [path, value] of Object.entries(generatedFiles ?? {})) {
    const dest = (options.generatedAtRoot ? '' : prefix) + checked(path);
    if (entries.has(dest) || typeof value !== 'string' && !(value instanceof Uint8Array)) throw Error('INVALID_GENERATED_FILE');
    entries.set(dest, typeof value === 'string' ? Buffer.from(value) : value);
  }
  if (!entries.size || !Number.isSafeInteger(maxExpandedBytes) || maxExpandedBytes < 1) throw Error('INVALID_ARCHIVE');
  let size = 0;
  const manifest = createHash('sha256'), sorted = new Map<string, Uint8Array>();
  for (const path of [...entries.keys()].sort()) {
    const bytes = entries.get(path)!;
    if ((size += bytes.byteLength) > maxExpandedBytes) throw Error('ARCHIVE_LIMIT');
    manifest.update(path + '\0' + hash(bytes) + '\n');
    sorted.set(path, bytes);
  }
  const bytes = buildZipArchive(sorted);
  return { commitOid, manifestDigest: manifest.digest('hex'), blobDigest: hash(bytes), bytes, paths: [...sorted.keys()] };
}

export function buildPinnedGitArchiveFromRepo(repo: string, commitOid: string, options: ArchiveTransformOptions = {}) {
  commit.parse(commitOid);
  let remaining = options.maxExpandedBytes ?? maxBytes;
  function read(args: string[], maxBuffer: number) {
    return execFileSync('git', ['--no-replace-objects', '--no-optional-locks', '-c', 'core.hooksPath=/dev/null', ...args],
      { cwd: repo, encoding: 'buffer', timeout: 15000, maxBuffer, stdio: 'pipe', env: {
        PATH: '/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1',
      } });
  }
  if (read(['cat-file', '-t', commitOid], 128).toString().trim() !== 'commit') throw Error('INVALID_COMMIT');
  const tree = new TextDecoder('utf-8', { fatal: true }).decode(read(['ls-tree', '-r', '-z', commitOid], maxBytes));
  const entries = new Map<string, Uint8Array>();
  for (const row of tree.split('\0')) {
    if (!row) continue;
    const at = row.indexOf('\t');
    const [mode, type, oid] = row.slice(0, at).split(' ');
    if (!['100644', '100755'].includes(mode) || type !== 'blob') throw Error('UNSAFE_GIT_ENTRY');
    const path = checked(row.slice(at + 1));
    const bytes = read(['cat-file', 'blob', commit.parse(oid)], Math.max(1, remaining));
    if ((remaining -= bytes.length) < 0) throw Error('ARCHIVE_LIMIT');
    entries.set(path, bytes);
  }
  return finalizeArchive(entries, commitOid, options);
}

export function buildPinnedGitArchiveFromZip(bytes: Uint8Array, commitOid: string, options: ArchiveTransformOptions = {}) {
  const entries = extractZipArchive(bytes, options.maxExpandedBytes ?? maxBytes, options.stripRoot ?? true);
  return finalizeArchive(entries, commitOid, options);
}

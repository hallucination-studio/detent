import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, posix } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

const MAX_BUNDLE_FILES = 16384;
const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;

interface BundleSection {
  section: 'workspace' | 'repos' | 'room-skills' | 'shared-skills' | 'history' | 'context' | 'plugins' | 'profile';
  path: string;
  kind: 'dir' | 'file';
  mode: number;
  offset?: number;
  length?: number;
  sha256?: string;
}

interface BundleHeader {
  version: 1;
  totalBytes: number;
  hostPluginsDir?: string;
  entries: BundleSection[];
}

function validateRelativePath(rel: string, allowGitMetadata = false) {
  if (!rel || rel.length > 1024 || rel.startsWith('/') || /[\\\0]/.test(rel)) throw Error('UNSAFE_BUNDLE_PATH');
  const parts = rel.split('/');
  if (parts.some(p => !p || p === '.' || p === '..' || (!allowGitMetadata && p.toLowerCase() === '.git')))
    throw Error('UNSAFE_BUNDLE_PATH');
  if (allowGitMetadata && parts.some((p, idx) => p.toLowerCase() === '.git' && parts[idx + 1]?.toLowerCase() === 'hooks'))
    throw Error('UNSAFE_BUNDLE_PATH');
  return posix.normalize(rel);
}

function collectTree(
  section: BundleSection['section'],
  rootDir: string,
  prefix: string,
  entries: BundleSection[],
  chunks: Buffer[],
  totals: { bytes: number },
  allowFilter?: (relPath: string) => boolean,
) {
  if (!existsSync(rootDir)) return;
  const rootStat = lstatSync(rootDir);
  if (!rootStat.isDirectory()) throw Error('UNSAFE_BUNDLE_SOURCE');
  const allowGit = section === 'workspace' || section === 'repos';
  for (const name of readdirSync(rootDir).sort()) {
    if (!allowGit && name.toLowerCase() === '.git') continue;
    const rel = prefix ? prefix + '/' + name : name;
    if (allowGit && (rel === '.git/hooks' || rel.endsWith('/.git/hooks'))) continue;
    validateRelativePath(rel, allowGit);
    if (allowFilter && !allowFilter(rel)) continue;
    const full = join(rootDir, name);
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) throw Error('UNSAFE_BUNDLE_SYMLINK');
    if (stat.isDirectory()) {
      entries.push({ section, path: rel, kind: 'dir', mode: stat.mode & 0o777 });
      if (entries.length > MAX_BUNDLE_FILES) throw Error('BUNDLE_FILE_LIMIT');
      collectTree(section, full, rel, entries, chunks, totals, allowFilter);
    } else if (stat.isFile()) {
      const content = readFileSync(full);
      totals.bytes += content.byteLength;
      if (totals.bytes > MAX_BUNDLE_BYTES) throw Error('BUNDLE_SIZE_LIMIT');
      const offset = chunks.reduce((n, b) => n + b.byteLength, 0);
      chunks.push(content);
      entries.push({
        section,
        path: rel,
        kind: 'file',
        mode: stat.mode & 0o777,
        offset,
        length: content.byteLength,
        sha256: createHash('sha256').update(content).digest('hex'),
      });
      if (entries.length > MAX_BUNDLE_FILES) throw Error('BUNDLE_FILE_LIMIT');
    }
  }
}

export function packWorkerSnapshot(inputs: {
  workspace: string;
  reposDir?: string;
  roomSkills?: string;
  sharedSkills?: string;
  history?: string;
  pluginsDir?: string;
  profileDir?: string;
  contextFile: string;
}): Buffer {
  const entries: BundleSection[] = [];
  const chunks: Buffer[] = [];
  const totals = { bytes: 0 };

  collectTree('workspace', inputs.workspace, '', entries, chunks, totals);
  if (inputs.reposDir) collectTree('repos', inputs.reposDir, '', entries, chunks, totals);
  if (inputs.roomSkills) collectTree('room-skills', inputs.roomSkills, '', entries, chunks, totals);
  if (inputs.sharedSkills) collectTree('shared-skills', inputs.sharedSkills, '', entries, chunks, totals);
  if (inputs.history) collectTree('history', inputs.history, '', entries, chunks, totals);
  if (inputs.pluginsDir) {
    collectTree('plugins', inputs.pluginsDir, '', entries, chunks, totals,
      rel => rel !== 'node_modules' && !rel.startsWith('node_modules/'));
  }
  if (inputs.profileDir) collectTree('profile', inputs.profileDir, '', entries, chunks, totals);

  const ctxStat = lstatSync(inputs.contextFile);
  if (!ctxStat.isFile() || ctxStat.isSymbolicLink()) throw Error('UNSAFE_CONTEXT_FILE');
  const ctxBytes = readFileSync(inputs.contextFile);
  totals.bytes += ctxBytes.byteLength;
  if (totals.bytes > MAX_BUNDLE_BYTES) throw Error('BUNDLE_SIZE_LIMIT');
  const offset = chunks.reduce((n, b) => n + b.byteLength, 0);
  chunks.push(ctxBytes);
  entries.push({
    section: 'context',
    path: 'context.json',
    kind: 'file',
    mode: 0o400,
    offset,
    length: ctxBytes.byteLength,
    sha256: createHash('sha256').update(ctxBytes).digest('hex'),
  });

  return encodeBundle({ version: 1, totalBytes: totals.bytes, hostPluginsDir: inputs.pluginsDir, entries }, chunks);
}

const ALLOWED_HISTORY_ROOTS = new Set(['sessions', 'learning', 'rooms', 'session-query.sqlite']);

function isAllowedHistoryPath(rel: string): boolean {
  const top = rel.split('/')[0];
  if (ALLOWED_HISTORY_ROOTS.has(top)) return true;
  // Allow single-level regular files written inside DETENT_HISTORY_DIR (never hidden config or executables).
  return !rel.includes('/') && !rel.startsWith('.') && /^[\w.-]{1,128}$/.test(rel);
}

export function packHistoryCheckpoint(historyDir: string): Buffer {
  const entries: BundleSection[] = [];
  const chunks: Buffer[] = [];
  const totals = { bytes: 0 };
  collectTree('history', historyDir, '', entries, chunks, totals, isAllowedHistoryPath);
  return encodeBundle({ version: 1, totalBytes: totals.bytes, entries }, chunks);
}

function encodeBundle(header: BundleHeader, chunks: Buffer[]): Buffer {
  const meta = Buffer.from(JSON.stringify(header), 'utf8');
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(meta.byteLength, 0);
  return gzipSync(Buffer.concat([len, meta, ...chunks]), { level: 1 });
}

function decodeBundle(compressed: Uint8Array): { header: BundleHeader; body: Buffer } {
  const raw = gunzipSync(compressed, { maxOutputLength: MAX_BUNDLE_BYTES + 4 * 1024 * 1024 });
  if (raw.byteLength < 4) throw Error('CORRUPT_BUNDLE');
  const metaLen = raw.readUInt32BE(0);
  if (metaLen < 2 || metaLen > 4 * 1024 * 1024 || raw.byteLength < 4 + metaLen) throw Error('CORRUPT_BUNDLE');
  const header = JSON.parse(raw.subarray(4, 4 + metaLen).toString('utf8')) as BundleHeader;
  if (header.version !== 1 || !Array.isArray(header.entries) || header.entries.length > MAX_BUNDLE_FILES ||
      !Number.isSafeInteger(header.totalBytes) || header.totalBytes < 0 || header.totalBytes > MAX_BUNDLE_BYTES)
    throw Error('CORRUPT_BUNDLE');
  return { header, body: raw.subarray(4 + metaLen) };
}

export function unpackWorkerSnapshot(compressed: Uint8Array, targets: {
  workspace: string;
  reposDir?: string;
  roomSkills: string;
  sharedSkills?: string;
  history?: string;
  pluginsDir?: string;
  profileDir?: string;
  contextFile: string;
  readonlySubdirs?: readonly string[];
}) {
  const { header, body } = decodeBundle(compressed);
  const dirsToLock: { path: string; mode: number }[] = [];
  for (const entry of header.entries) {
    if (entry.section === 'context') {
      if (entry.path !== 'context.json' || entry.kind !== 'file') throw Error('CORRUPT_CONTEXT_ENTRY');
      const slice = extractSlice(body, entry);
      writeFileSync(targets.contextFile, slice, { mode: 0o400 });
      chmodSync(targets.contextFile, 0o400);
      continue;
    }
    const rel = validateRelativePath(entry.path, entry.section === 'workspace' || entry.section === 'repos');
    const base = entry.section === 'workspace' ? targets.workspace
      : entry.section === 'repos' ? targets.reposDir
      : entry.section === 'room-skills' ? targets.roomSkills
      : entry.section === 'shared-skills' ? targets.sharedSkills
      : entry.section === 'plugins' ? targets.pluginsDir
      : entry.section === 'profile' ? targets.profileDir
      : entry.section === 'history' ? targets.history : undefined;
    if (!base) continue;
    const dest = join(base, rel);
    const readonly = entry.section === 'repos' || entry.section === 'room-skills' || entry.section === 'shared-skills' ||
      entry.section === 'plugins' || entry.section === 'profile' ||
      (entry.section === 'workspace' && (targets.readonlySubdirs?.length
        ? targets.readonlySubdirs.includes(rel.split('/')[0])
        : (entry.mode & 0o222) === 0));
    if (entry.kind === 'dir') {
      mkdirSync(dest, { recursive: true, mode: 0o700 });
      if (readonly && entry.section !== 'plugins' && entry.section !== 'profile')
        dirsToLock.push({ path: dest, mode: 0o500 });
    } else {
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      let slice = extractSlice(body, entry);
      if (entry.section === 'profile' && rel === 'cordis.patch.yml' && header.hostPluginsDir && targets.pluginsDir) {
        const patched = slice.toString('utf8').replaceAll(header.hostPluginsDir, targets.pluginsDir);
        slice = Buffer.from(patched, 'utf8');
      }
      const fileMode = entry.section === 'history' ? 0o600
        : (entry.section === 'room-skills' || entry.section === 'shared-skills' ||
           entry.section === 'plugins' || entry.section === 'profile') ? 0o400
        : readonly ? ((entry.mode & 0o111) ? 0o555 : 0o444) : 0o600;
      writeFileSync(dest, slice, { mode: fileMode });
      chmodSync(dest, fileMode);
    }
  }
  for (const d of dirsToLock.sort((a, b) => b.path.length - a.path.length)) chmodSync(d.path, d.mode);
}

export function unpackHistoryCheckpoint(compressed: Uint8Array, hostHistoryDir: string) {
  const rootStat = lstatSync(hostHistoryDir);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink() || (rootStat.mode & 0o077) !== 0)
    throw Error('UNSAFE_HOST_HISTORY');
  const { header, body } = decodeBundle(compressed);
  for (const entry of header.entries) {
    if (entry.section !== 'history') throw Error('UNEXPECTED_CHECKPOINT_SECTION');
    const rel = validateRelativePath(entry.path);
    if (!isAllowedHistoryPath(rel)) throw Error('DISALLOWED_HISTORY_PATH');
    const dest = join(hostHistoryDir, rel);
    assertNoSymlinkChain(hostHistoryDir, rel);
    if (entry.kind === 'dir') {
      mkdirSync(dest, { recursive: true, mode: 0o700 });
    } else {
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      const slice = extractSlice(body, entry);
      const temp = join(dirname(dest), '.tmp-' + randomUUID());
      writeFileSync(temp, slice, { mode: 0o600, flag: 'wx', flush: true });
      try { renameSync(temp, dest); }
      catch (err) {
        try { unlinkSync(temp); } catch { void 0; }
        throw err;
      }
    }
  }
}

export function unlockTree(dir: string) {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return;
  try { chmodSync(dir, 0o700); } catch { void 0; }
  for (const name of readdirSync(dir)) unlockTree(join(dir, name));
}

function assertNoSymlinkChain(rootDir: string, rel: string) {

  let cur = rootDir;
  for (const part of rel.split('/')) {
    cur = join(cur, part);
    const st = lstatSync(cur, { throwIfNoEntry: false });
    if (st?.isSymbolicLink()) throw Error('UNSAFE_HISTORY_SYMLINK');
  }
}

function extractSlice(body: Buffer, entry: BundleSection): Buffer {
  const { offset, length, sha256 } = entry;
  if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset! < 0 || length! < 0 ||
      offset! + length! > body.byteLength || typeof sha256 !== 'string') throw Error('CORRUPT_BUNDLE_SLICE');
  const slice = body.subarray(offset!, offset! + length!);
  if (createHash('sha256').update(slice).digest('hex') !== sha256) throw Error('BUNDLE_DIGEST_MISMATCH');
  return slice;
}

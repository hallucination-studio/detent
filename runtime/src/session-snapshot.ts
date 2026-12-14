import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { decodeUtf8, encodeUtf8, safeNumber } from '../../storage/src/index.js';
import type { TurnBinding } from './auth.js';
import type { SessionPaths } from './sessions.js';

export type SnapshotRow = {
  session_id: Buffer; snapshot_format: number; snapshot_version: string;
  project_segment: Buffer | null; session_log: Buffer | null; child_logs: Buffer | null;
  manifest: Buffer | null; snapshot_digest: Buffer | null; encryption_key_id: Buffer | null;
};
export type SnapshotKey = { bytes: Buffer; id: Buffer };

const filename = 'session.v4.jsonl.zstd';
const segment = z.string().regex(/^[\w~-][\w.~-]{0,254}$/);
const manifestSchema = z.strictObject({
  project: segment, session: segment, length: z.int().positive(),
  children: z.array(z.strictObject({ id: segment, length: z.int().positive() })),
});

function checkSize(size: number, max: number) {
  if (size > max) throw Error('SESSION_SNAPSHOT_TOO_LARGE');
}

function checksum(manifest: Buffer, main: Buffer, children: Buffer) {
  return createHash('sha256').update(manifest).update(main).update(children).digest();
}

function aad(binding: TurnBinding, paths: SessionPaths, version: number, part: string, manifest: Buffer) {
  return Buffer.concat([Buffer.from(JSON.stringify([binding.projectId, binding.issueIid, binding.trustDomain,
    paths.mode, paths.sessionId, version, part])), manifest]);
}

function encrypt(bytes: Buffer, key: SnapshotKey, context: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key.bytes, iv);
  cipher.setAAD(context);
  return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

function decrypt(bytes: Buffer, key: SnapshotKey, context: Buffer) {
  const cipher = createDecipheriv('aes-256-gcm', key.bytes, bytes.subarray(0, 12));
  cipher.setAAD(context);
  cipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
}

function directory(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && !stat.isDirectory()) throw Error('SESSION_PATH_DENIED');
  return !!stat;
}

function logSize(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile() || stat.nlink !== 1) throw Error('SESSION_PATH_DENIED');
  if (!stat.size) throw Error('SESSION_SNAPSHOT_CORRUPT');
  return stat.size;
}

function readLog(path: string, size: number) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== size) throw Error('SESSION_PATH_DENIED');
    const bytes = readFileSync(fd);
    if (bytes.length !== size) throw Error('SESSION_SNAPSHOT_CORRUPT');
    return bytes;
  } finally { closeSync(fd); }
}

function subdirs(path: string) {
  const dirs: string[] = [];
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) throw Error('SESSION_PATH_DENIED');
    if (entry.isDirectory()) dirs.push(entry.name);
  }
  return dirs.sort();
}

// Sibling logs share the original DSH project segment. Lengths delimit the binary bundle.
export function captureSnapshot(paths: SessionPaths, binding: TurnBinding, version: number,
  previous: Buffer | null, max: number, key?: SnapshotKey) {
  const root = join(paths.sessionHome, 'sessions');
  if (!directory(paths.sessionHome) || !directory(root)) return;
  const projects = subdirs(root).filter(name => {
    const dir = join(root, name, paths.sessionId);
    return directory(dir) && logSize(join(dir, filename)) !== undefined;
  });
  if (!projects.length) return;
  if (projects.length !== 1) throw Error('SESSION_SNAPSHOT_CORRUPT');
  const project = segment.parse(projects[0]);
  const base = join(root, project);
  const path = (id: string) => join(base, id, filename);
  const length = logSize(path(paths.sessionId))!;
  let size = length;
  checkSize(size, max);
  const children = [];
  for (const id of subdirs(base)) {
    if (id === paths.sessionId) continue;
    const bytes = logSize(path(id));
    if (bytes === undefined) continue;
    size += bytes;
    checkSize(size, max);
    children.push({ id: segment.parse(id), length: bytes });
  }
  const manifest = Buffer.from(JSON.stringify({ project, session: paths.sessionId, length, children }));
  checkSize(size + manifest.length, max);
  const main = readLog(path(paths.sessionId), length);
  const bundle = Buffer.concat(children.map(child => readLog(path(child.id), child.length)));
  const digest = checksum(manifest, main, bundle);
  if (previous?.equals(digest)) return;
  const next = safeNumber(BigInt(version) + 1n);
  const seal = (bytes: Buffer, part: string) => key
    ? encrypt(bytes, key, aad(binding, paths, next, part, manifest)) : bytes;
  return { next, project: encodeUtf8(project, 255), main: seal(main, 'main'),
    children: bundle.length ? seal(bundle, 'children') : null, manifest, digest, keyId: key?.id ?? null };
}

export function hydrateSnapshot(paths: SessionPaths, binding: TurnBinding, row: SnapshotRow,
  version: number, max: number, key?: SnapshotKey) {
  const { manifest, session_log: log, child_logs: bundle, encryption_key_id: keyId } = row;
  if (row.snapshot_format !== 4 || !row.session_id.equals(Buffer.from(paths.sessionId)))
    throw Error('SESSION_SNAPSHOT_CORRUPT');
  if (!version) return;
  if (!manifest || !log || !row.snapshot_digest) throw Error('SESSION_SNAPSHOT_CORRUPT');
  const overhead = keyId ? (bundle ? 56 : 28) : 0;
  checkSize(manifest.length + log.length + (bundle?.length ?? 0) - overhead, max);
  let meta: z.infer<typeof manifestSchema>, main: Buffer, children: Buffer;
  try {
    meta = manifestSchema.parse(JSON.parse(decodeUtf8(manifest)));
    if (meta.project !== decodeUtf8(row.project_segment) || meta.session !== paths.sessionId ||
        !manifest.equals(Buffer.from(JSON.stringify(meta))) || (keyId && !keyId.equals(key?.id ?? Buffer.alloc(0))))
      throw Error('INVALID_MANIFEST');
    const open = (bytes: Buffer, part: string) => keyId
      ? decrypt(bytes, key!, aad(binding, paths, version, part, manifest)) : bytes;
    main = open(log, 'main');
    children = bundle ? open(bundle, 'children') : Buffer.alloc(0);
    if (main.length !== meta.length || !!bundle !== !!meta.children.length ||
        meta.children.reduce((sum, child) => sum + child.length, 0) !== children.length ||
        meta.children.some(({ id }, i) => id === paths.sessionId || (i > 0 && id <= meta.children[i - 1].id)) ||
        !row.snapshot_digest.equals(checksum(manifest, main, children))) throw Error('INVALID_SNAPSHOT');
  } catch { throw Error('SESSION_SNAPSHOT_CORRUPT'); }

  const restore = (id: string, bytes: Buffer) => {
    const dir = join(paths.sessionHome, 'sessions', meta.project, id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, filename), bytes, { flag: 'wx', mode: 0o600 });
  };
  restore(paths.sessionId, main);
  let offset = 0;
  for (const child of meta.children) {
    restore(child.id, children.subarray(offset, offset + child.length));
    offset += child.length;
  }
}

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { computeThreadSessionKey } from '../../runtime/src/execution/session-store.ts';
import { classification } from '../contracts.ts';
import { digest } from '../seal.ts';

const id = z.string().min(1);
const principal = z.object({
  channel: id, permissionDomain: id, projectId: z.union([id, z.int().positive()]),
  speakerId: id, audience: classification, internal: z.boolean(),
});
export type Principal = z.infer<typeof principal>;
const threadKey = principal.omit({ speakerId: true }).extend({ topic: id, threadScope: id });

function directory(path: string, create = false) {
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info && (!info.isDirectory() || info.uid !== process.getuid?.()))
    throw Error(create ? 'UNSAFE_MEMORY' : 'UNSAFE_HISTORY');
  return info && path;
}

function historyPartition(path: string, key: string, shared = false) {
  if (!isAbsolute(path) || resolve(path) === sep) throw Error('UNSAFE_MEMORY');
  const root = directory(resolve(path), true)!;
  const parent = shared ? directory(join(root, 'threads'), true)! : root;
  const dir = directory(join(parent, key), true)!;
  const history = directory(join(dir, 'history'), true)!;
  for (const name of ['sessions', 'rooms']) directory(join(history, name));
  return { root, history, origin: directory(join(dir, 'origin'), true)! };
}

export function memoryPartition(path: string, identity: Partial<Principal>) {
  return historyPartition(path, digest(principal.parse(identity)));
}

export function threadHistoryPartition(path: string, thread: z.infer<typeof threadKey>) {
  return historyPartition(path, computeThreadSessionKey(threadKey.parse(thread)), true);
}

const logFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

function readSharedLog(path: string) {
  const fd = openSync(path, logFlags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1) throw Error('UNSAFE_HISTORY');
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

export function copyThreadSessions(from: string, to: string, tokens: readonly string[] = []) {
  function copy(source: string, destination: string, depth: number) {
    if (!directory(source)) return;
    directory(destination, true);
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const path = join(source, entry.name), target = join(destination, entry.name);
      if (entry.isSymbolicLink() || tokens.some(token => entry.name.includes(token))) throw Error('UNSAFE_HISTORY');
      if (entry.isDirectory() && depth < 2) copy(path, target, depth + 1);
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) continue;
      let log = readSharedLog(path).toString('utf8');
      for (const token of tokens) log = log.replaceAll(token, '[redacted]');
      const tmp = join(destination, '.' + randomUUID());
      writeFileSync(tmp, log, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, target);
    }
  }
  copy(join(from, 'sessions'), join(to, 'sessions'), 0);
}

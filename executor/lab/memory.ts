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
  return { root, history, origin: directory(join(dir, 'origin'), true)!, catalog: directory(join(dir, 'catalog'), true)! };
}

export function memoryPartition(path: string, identity: Partial<Principal>) {
  return historyPartition(path, digest(principal.parse(identity)));
}

export function threadHistoryPartition(path: string, thread: z.infer<typeof threadKey>) {
  return historyPartition(path, computeThreadSessionKey(threadKey.parse(thread)), true);
}

// Only the latest generation of this session can restore a plan restriction.
function* sessionLogs(dir: string, sessionId: string, nested = false): Generator<string> {
  if (!directory(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.name === sessionId + '.jsonl') yield path;
    if (entry.name === sessionId && directory(path)) {
      const latest = readdirSync(path).filter(file => /^session(?:\.v[1-9]\d*)?\.jsonl$/.test(file))
        .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
      if (latest) yield join(path, latest);
    } else if (!nested && entry.isDirectory()) yield* sessionLogs(path, sessionId, true);
  }
}

function readLog(path: string, share: boolean, limit = Infinity) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.() || (share && stat.nlink !== 1)) throw Error('UNSAFE_HISTORY');
    return stat.size > limit ? undefined : readFileSync(fd);
  } finally { closeSync(fd); }
}

export async function sessionPlanActive(history: string, sessionId: string) {
  let remaining = 32 * 1024 * 1024;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (const path of sessionLogs(join(history, 'sessions'), sessionId)) {
    const log = readLog(path, false, remaining);
    if (!log || (remaining -= log.length) < 0) return true;
    let active = false;
    try {
      for (const line of decoder.decode(log).split('\n')) {
        if (Buffer.byteLength(line) > 4 * 1024 * 1024) return true;
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.type === 'plan/mode' && typeof event.data?.active === 'boolean') active = event.data.active;
      }
    } catch { return true; }
    if (active) return true;
  }
  return false;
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
      let log = readLog(path, true)!.toString('utf8');
      for (const token of tokens) log = log.replaceAll(token, '[redacted]');
      const tmp = join(destination, '.' + randomUUID());
      writeFileSync(tmp, log, { mode: 0o600, flag: 'wx' });
      renameSync(tmp, target);
    }
  }
  copy(join(from, 'sessions'), join(to, 'sessions'), 0);
}

import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { computeThreadSessionKey } from '../../runtime/src/execution/session-store.ts';
import { classification } from '../connectors/types.ts';
import { digest } from '../seal.ts';

const principal = z.object({
  channel: z.string().min(1),
  permissionDomain: z.string().min(1), projectId: z.union([z.string().min(1), z.int().positive()]),
  speakerId: z.string().min(1), audience: classification, internal: z.boolean(),
});
export type Principal = z.infer<typeof principal>;
const threadKey = principal.omit({ speakerId: true }).extend({
  topic: z.string().min(1), threadScope: z.string().min(1),
});

function privateDirectory(path: string) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700 ||
      realpathSync(path) !== path) throw Error('UNSAFE_MEMORY');
  return path;
}

// Only the guest data and the empty session origin are mounted. The partition
// parent, promotion store, other principals and actual DSH configuration are not.
export function memoryPartition(path: string, identity: Partial<Principal>) {
  return historyPartition(path, digest(principal.parse(identity)), false);
}

export function threadHistoryPartition(path: string, thread: z.infer<typeof threadKey>) {
  return historyPartition(path, computeThreadSessionKey(threadKey.parse(thread)), true);
}

function historyPartition(path: string, key: string, shared: boolean) {
  if (!isAbsolute(path)) throw Error('UNSAFE_MEMORY');
  const parts = resolve(path).split(sep).filter(Boolean);
  let parent: string = sep;
  // macOS exposes the system temporary directories through fixed aliases.
  if (process.platform === 'darwin' && ['tmp', 'var'].includes(parts[0]) && parts.length > 1)
    parent = realpathSync(join(parent, parts.shift()!));
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const entry = lstatSync(parent, { throwIfNoEntry: false });
    if (!entry) privateDirectory(parent);
    else if (!entry.isDirectory()) throw Error('UNSAFE_MEMORY');
  }
  if (!parts.length) throw Error('UNSAFE_MEMORY');
  const root = privateDirectory(join(parent, parts.at(-1)!));
  const dir = privateDirectory(join(shared ? privateDirectory(join(root, 'threads')) : root, key));
  const history = privateDirectory(join(dir, 'history'));
  for (const name of ['sessions', 'learning', 'rooms', 'session-query.sqlite']) {
    const stat = lstatSync(join(history, name), { throwIfNoEntry: false });
    if (stat && (stat.uid !== process.getuid?.() ||
        (name.endsWith('.sqlite') ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()))) throw Error('UNSAFE_HISTORY');
  }
  return { root, history, origin: privateDirectory(join(dir, 'origin')), catalog: privateDirectory(join(dir, 'catalog')) };
}

// Only native session generations cross Labs. Never hand off the writable room,
// query cache, learning files, or a credential echoed into a tool result.
export function copyThreadSessions(from: string, to: string, tokens: readonly string[] = []) {
  function copy(source: string, destination: string, depth: number) {
    const info = lstatSync(source, { throwIfNoEntry: false });
    if (!info) return;
    if (!info.isDirectory() || info.uid !== process.getuid?.() || realpathSync(source) !== source)
      throw Error('UNSAFE_HISTORY');
    privateDirectory(destination);
    for (const entry of readdirSync(source, { withFileTypes: true })) {
      const path = join(source, entry.name), target = join(destination, entry.name);
      if (entry.isSymbolicLink() || tokens.some(token => entry.name.includes(token))) throw Error('UNSAFE_HISTORY');
      if (entry.isDirectory() && depth < 2) {
        copy(path, target, depth + 1);
      } else if (entry.name.endsWith('.jsonl') && entry.isFile()) {
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || realpathSync(path) !== path ||
              lstatSync(path).ino !== stat.ino) throw Error('UNSAFE_HISTORY');
          let log = readFileSync(fd, 'utf8');
          for (const token of tokens) log = log.replaceAll(token, '[redacted]');
          const tmp = join(destination, '.' + randomUUID());
          writeFileSync(tmp, log, { mode: 0o600, flag: 'wx' });
          renameSync(tmp, target);
        } finally { closeSync(fd); }
      }
    }
  }
  copy(join(from, 'sessions'), join(to, 'sessions'), 0);
}

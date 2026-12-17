import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { classification } from '../connectors/types.ts';
import { digest } from '../seal.ts';

const principal = z.object({
  channel: z.string().min(1),
  permissionDomain: z.string().min(1), projectId: z.union([z.string().min(1), z.int().positive()]),
  speakerId: z.string().min(1), audience: classification, internal: z.boolean(),
});
export type Principal = z.infer<typeof principal>;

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
  const who = principal.parse(identity);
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
  const dir = privateDirectory(join(root, digest(who)));
  const history = privateDirectory(join(dir, 'history'));
  for (const name of ['sessions', 'learning', 'rooms', 'session-query.sqlite']) {
    const stat = lstatSync(join(history, name), { throwIfNoEntry: false });
    if (stat && (stat.uid !== process.getuid?.() ||
        (name.endsWith('.sqlite') ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()))) throw Error('UNSAFE_HISTORY');
  }
  return { root, history, origin: privateDirectory(join(dir, 'origin')), catalog: privateDirectory(join(dir, 'catalog')) };
}

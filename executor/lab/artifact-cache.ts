import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, constants, lstatSync, mkdirSync } from 'node:fs';
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const suffix = '.artifact';

export function diskCache(dir: string, budget: number) {
  if (!isAbsolute(dir) || dir === '/') throw Error('INVALID_CACHE_DIR');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.()) throw Error('INVALID_CACHE_DIR');
  chmodSync(dir, 0o700);

  async function prune() {
    const entries = [];
    let size = 0;
    for (const name of await readdir(dir)) {
      if (!/^[a-f0-9]{64}\.artifact$/.test(name)) continue;
      const path = join(dir, name);
      const info = await lstat(path).catch(() => undefined);
      if (!info?.isFile()) continue;
      size += info.size;
      entries.push({ path, size: info.size, time: info.mtimeMs });
    }
    for (const item of entries.sort((a, b) => a.time - b.time)) {
      if (size <= budget) break;
      await unlink(item.path).catch(() => undefined);
      size -= item.size;
    }
  }

  return (url: URL, headers?: Readonly<Record<string, string>>) => {
    const path = join(dir, hash(url.href) + suffix);
    // A private response must never become a public hit or cross a credential rotation.
    const scope = headers ? hash(JSON.stringify(headers)) : '';
    return {
      async read() {
        const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
          .catch(() => undefined);
        if (!file) return;
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || info.mode & 0o077) throw Error('INVALID_CACHE_ENTRY');
          const buf = Buffer.alloc(16384);
          const { bytesRead } = await file.read(buf, 0, buf.length, 0);
          const end = buf.subarray(0, bytesRead).indexOf(10);
          if (end < 0) throw Error('INVALID_CACHE_HEADER');
          const [type, storedScope] = JSON.parse(buf.toString('utf8', 0, end));
          if (scope !== storedScope || !(type === null || typeof type === 'string')) throw Error('CACHE_MISS');
          return { type, size: info.size - end - 1, body: file.createReadStream({ start: end + 1 }) };
        } catch {
          await file.close();
          return;
        }
      },
      async start(type: string | null) {
        const tmp = join(dir, '.' + randomUUID());
        const file = await open(tmp, 'wx', 0o600);
        let done = false;
        async function discard() {
          if (done) return;
          done = true;
          await file.close().catch(() => undefined);
          await unlink(tmp).catch(() => undefined);
        }
        async function write(bytes: string | Uint8Array) {
          if (!done) await file.writeFile(bytes).catch(discard);
        }
        await write(JSON.stringify([type, scope]) + '\n');
        return { write, discard, async commit() {
          if (done) return;
          await file.close();
          await rename(tmp, path);
          done = true;
          await prune().catch(() => undefined);
        } };
      },
    };
  };
}

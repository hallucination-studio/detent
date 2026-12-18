import { createHash, createHmac, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import { equal } from './server.ts';

export function canonical(data: unknown): string {
  return JSON.stringify(data, (_, value) => {
    if (typeof value === 'number' && !Number.isFinite(value)) throw Error('INVALID_NUMBER');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]]));
  });
}
export const digest = (data: unknown) => createHash('sha256').update(canonical(data)).digest('hex');
export const code = () => 'D-' + randomBytes(4).toString('hex').toUpperCase();

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Write once. A crash before link leaves no visible record, a crash afterwards never replaces one.
export class Seals {
  constructor(private readonly dir: string, private readonly key: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const info = lstatSync(dir);
    if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.() || key.length < 32)
      throw Error('UNSAFE_VAULT');
  }

  sign(value: string) { return createHmac('sha256', this.key).update(value).digest('hex'); }

  private path(id: string) {
    if (!/^(?:D-[A-F0-9]{8}\.(change|thread|vote|votes|stale)|[a-f0-9]{64}\.(fence|negative|attempt|task|done|composite|resolved|output))$/.test(id))
      throw Error('BAD_REFERENCE');
    return join(this.dir, id);
  }

  put(id: string, data: unknown) {
    this.write(id, data, false);
  }

  async voting<T>(id: string, run: () => Promise<T>) {
    let result!: T;
    await exclusive(this.path(id + '.votes') + '.lock', this, async () => { result = await run(); });
    return result;
  }

  appendVote(id: string, vote: import('./change.ts').Vote) {
    const name = id + '.votes';
    const prior = this.has(name) ? this.get<import('./change.ts').Vote[]>(name) : [];
    if (prior.some(v => v.approver === vote.approver || v.source === vote.source)) throw Error('DUPLICATE_APPROVER');
    const votes = [...prior, vote];
    this.write(name, votes, true);
    return votes;
  }

  // The caller owns the exclusive scope lock and has proven the prior attempt had zero applied effect.
  retire(id: string) {
    if (!/^[a-f0-9]{64}\.(negative|attempt|task)$/.test(id)) throw Error('BAD_REFERENCE');
    try {
      unlinkSync(this.path(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  // The caller owns the exclusive scope lock. Only the signed high-water mark is replaceable.
  advance(scope: string, epoch: number) {
    const id = scope + '.fence';
    const previous = this.has(id) ? this.get<number>(id) : 0;
    if (!Number.isSafeInteger(previous) || !Number.isSafeInteger(epoch) || epoch <= previous) throw Error('STALE_FENCE');
    this.write(id, epoch, true);
  }

  private write(id: string, data: unknown, replace: boolean) {
    const dest = this.path(id);
    const body = canonical(data);
    if (Buffer.byteLength(body) > (id.endsWith('.change') ? changeLimit : 131072)) throw Error('TOO_LARGE');
    const temp = join(this.dir, randomBytes(16).toString('hex'));
    writeFileSync(temp, this.sign(id + '\n' + body) + '\n' + body, { flag: 'wx', mode: 0o400, flush: true });
    if (replace) renameSync(temp, dest);
    else {
      try { linkSync(temp, dest); }
      finally { unlinkSync(temp); }
    }
    const fd = openSync(this.dir, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  get<T>(id: string): T {
    const raw = readFileSync(this.path(id), 'utf8');
    if (!equal(raw.slice(0, 64), this.sign(id + raw.slice(64))) || raw[64] !== '\n') throw Error('SEAL_MISMATCH');
    return freeze(JSON.parse(raw.slice(65)));
  }

  has(id: string) {
    try { this.get(id); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
}

// 128 files at 256 KiB, plus JSON escaping and envelope metadata.
export const changeLimit = 68 * 1024 * 1024;

// A single trusted host owns this directory. Reap only a verifiably dead local owner.
// The second exclusive file prevents two waiters from unlinking a successor's lock.
export async function exclusive(path: string, seals: Seals, run: () => Promise<void>) {
  const owner = hostname() + '\n' + process.pid;
  const create = (file: string) => {
    try {
      writeFileSync(file, owner + '\n' + seals.sign(file + '\n' + owner), { mode: 0o600, flag: 'wx', flush: true });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return false;
    }
  };
  const deadline = Date.now() + 30000;
  while (!create(path)) {
    if (Date.now() >= deadline) throw Error('SCOPE_BUSY');
    const guard = path + '.reap';
    if (create(guard)) {
      try {
        const [host, pid, mac] = readFileSync(path, 'utf8').split('\n');
        if (host === hostname() && Number(pid) > 0 && mac && equal(mac, seals.sign(path + '\n' + host + '\n' + pid))) {
          try { process.kill(Number(pid), 0); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') unlinkSync(path); }
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      } finally { unlinkSync(guard); }
    }
    await delay(40);
  }
  try { await run(); } finally { unlinkSync(path); }
}

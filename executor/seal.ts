import { createHash, createHmac, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { equal } from './server.ts';
import { canonical } from './canonical.ts';

export { canonical };
export const digest = (data: unknown) => createHash('sha256').update(canonical(data)).digest('hex');
export const code = () => 'D-' + randomBytes(4).toString('hex').toUpperCase();

// Aggregate ceiling for the sealed request and its JSON representation.
export const changeLimit = 68 * 1024 * 1024;


export interface SealLockLease {
  readonly signal: AbortSignal;
  readonly assertHeld: () => void;
}

export interface SealBackend {
  putOnce(id: string, body: string, mac: string): Promise<void>;
  putReplace?(id: string, body: string, mac: string): Promise<void>;
  get(id: string): Promise<{ body: string; mac: string } | undefined>;
  has?(id: string): Promise<boolean>;
  retire(id: string): Promise<void>;
  putFence(scope: string, epoch: number, body: string, mac: string): Promise<void>;
  list?(prefix?: string): Promise<string[]>;
  withLock?<T>(lockKey: string, run: (lease?: SealLockLease) => Promise<T>): Promise<T>;
}

export const SEAL_ID_PATTERN = /^(?:[\w:-][\w.:-]{0,118}\.(?:proposal|receipt|thread|vote|votes|stale|rejected|source|route)|[a-f0-9]{64}\.(?:fence|attempt|done|output|rejected|cursor|vote|source|route))$/;
export const REPLACEABLE_SEAL_ID_PATTERN = /^(?:[\w:-][\w.:-]{0,118}\.(?:votes|receipt|route)|[a-f0-9]{64}\.(?:cursor|route))$/;
export const RETIRE_ID_PATTERN = /^[a-f0-9]{64}\.attempt$/;

const pending = new Map<string, Promise<void>>();

function validate(id: string, pattern = SEAL_ID_PATTERN) {
  if (!pattern.test(id)) throw Error('BAD_REFERENCE');
  return id;
}

export class Seals {
  private readonly backend?: SealBackend;

  constructor(private readonly dir?: string, private readonly key = '', options: { backend?: SealBackend } = {}) {
    if (key.length < 32) throw Error('UNSAFE_VAULT');
    this.backend = options.backend;
    if (!this.backend) {
      if (!dir) throw Error('UNSAFE_VAULT');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
        throw Error('UNSAFE_VAULT');
    }
  }

  sign(value: string) { return createHmac('sha256', this.key).update(value).digest('hex'); }

  private path(id: string) {
    if (this.backend || !this.dir) throw Error('ASYNC_BACKEND_REQUIRED');
    return join(this.dir, validate(id));
  }

  private encode(id: string, data: unknown) {
    validate(id);
    const body = canonical(data);
    if (Buffer.byteLength(body) > changeLimit) throw Error('TOO_LARGE');
    return { body, mac: this.sign(id + '\n' + body) };
  }

  private decodeBody<T>(id: string, body: string, mac: string): T {
    if (!equal(mac, this.sign(id + '\n' + body))) throw Error('SEAL_MISMATCH');
    return JSON.parse(body);
  }

  // Publish complete records atomically. Only replaceable records and fences may overwrite.
  private write(id: string, data: unknown, replace = false) {
    const dest = this.path(id);
    const { body, mac } = this.encode(id, data);
    const temp = join(this.dir!, randomBytes(16).toString('hex'));
    writeFileSync(temp, mac + '\n' + body, { flag: 'wx', mode: 0o400, flush: true });
    try {
      if (replace) renameSync(temp, dest);
      else linkSync(temp, dest);
    } finally { if (!replace) unlinkSync(temp); }
    const fd = openSync(this.dir!, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  put(id: string, data: unknown) { this.write(id, data); }

  async putAsync(id: string, data: unknown) {
    if (!this.backend) return this.put(id, data);
    const { body, mac } = this.encode(id, data);
    await this.backend.putOnce(id, body, mac);
  }

  async putReplaceAsync(id: string, data: unknown) {
    validate(id, REPLACEABLE_SEAL_ID_PATTERN);
    if (!this.backend) return this.write(id, data, true);
    if (!this.backend.putReplace) throw Error('SEAL_REPLACE_UNSUPPORTED');
    const { body, mac } = this.encode(id, data);
    await this.backend.putReplace(id, body, mac);
  }

  async voting<T>(id: string, run: (lease?: SealLockLease) => Promise<T>) {
    const name = validate(id + '.votes');
    const key = this.backend ? name : resolve(this.path(name));
    const prior = pending.get(key);
    let release!: () => void;
    const turn = new Promise<void>(resolve => { release = resolve; });
    pending.set(key, turn);
    await prior;
    try { return await (this.backend?.withLock ? this.backend.withLock(name, run) : run()); }
    finally {
      release();
      if (pending.get(key) === turn) pending.delete(key);
    }
  }

  async retireAsync(id: string) {
    validate(id, RETIRE_ID_PATTERN);
    if (this.backend) return this.backend.retire(id);
    try { unlinkSync(this.path(id)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }

  async advanceAsync(scope: string, epoch: number) {
    const id = validate(scope + '.fence');
    if (!Number.isSafeInteger(epoch) || epoch <= 0) throw Error('STALE_FENCE');
    if (this.backend) {
      const { body, mac } = this.encode(id, epoch);
      return this.backend.putFence(scope, epoch, body, mac);
    }
    const previous = this.has(id) ? this.get<number>(id) : 0;
    if (!Number.isSafeInteger(previous) || epoch <= previous) throw Error('STALE_FENCE');
    this.write(id, epoch, true);
  }

  get<T>(id: string): T {
    const raw = readFileSync(this.path(id), 'utf8');
    if (raw[64] !== '\n') throw Error('SEAL_MISMATCH');
    return this.decodeBody<T>(id, raw.slice(65), raw.slice(0, 64));
  }

  async getAsync<T>(id: string): Promise<T> {
    validate(id);
    if (!this.backend) return this.get<T>(id);
    const record = await this.backend.get(id);
    if (!record) throw Object.assign(Error('SEAL_NOT_FOUND'), { code: 'ENOENT' });
    return this.decodeBody<T>(id, record.body, record.mac);
  }

  has(id: string) {
    try { this.get(id); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async hasAsync(id: string): Promise<boolean> {
    validate(id);
    if (!this.backend) return this.has(id);
    if (this.backend.has) return this.backend.has(id);
    try { await this.getAsync(id); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
}

const unsafeKeys = new Set(['__proto__', 'prototype', 'constructor']);

export function assertSafeJsonValue(value: unknown, depth = 0): void {
  if (depth > 96) throw Error('JSON_DEPTH');
  if (value === null || typeof value === 'boolean' || typeof value === 'string' ||
      typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || !Array.isArray(value) &&
      ![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw Error('UNSAFE_JSON');
  for (const key of Object.keys(value)) {
    const field = Object.getOwnPropertyDescriptor(value, key)!;
    if (unsafeKeys.has(key) || !('value' in field)) throw Error('UNSAFE_JSON');
    assertSafeJsonValue(field.value, depth + 1);
  }
}

export function parseSafeJson(raw: string, opts: { preserveUnsafeIntegersAsStrings?: boolean } = {}): unknown {
  const parsed = JSON.parse(raw, opts.preserveUnsafeIntegersAsStrings
    ? (_key, value, context?: { source?: string }) =>
      typeof value === 'number' && !Number.isSafeInteger(value) && /^-?\d+$/.test(context?.source ?? '')
        ? context!.source : value
    : undefined);
  assertSafeJsonValue(parsed);
  return parsed;
}

export function getJsonPointer(doc: unknown, ptr: string): unknown {
  if (!ptr) return doc;
  if (!ptr.startsWith('/') || /~(?![01])/.test(ptr)) throw Error('INVALID_POINTER');
  for (const segment of ptr.slice(1).split('/')) {
    const key = segment.replaceAll('~1', '/').replaceAll('~0', '~');
    if (unsafeKeys.has(key) || !doc || typeof doc !== 'object' || !Object.hasOwn(doc, key) ||
        Array.isArray(doc) && !/^(0|[1-9]\d*)$/.test(key)) return undefined;
    doc = (doc as Record<string, unknown>)[key];
  }
  return doc;
}

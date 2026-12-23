import { createHash, createHmac, randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';
import type { ArtifactRef, ArtifactStore } from './artifact-store.ts';
import type { ApprovalVote } from './contracts.ts';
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

// Aggregate ceiling for the sealed request and its JSON representation.
export const changeLimit = 68 * 1024 * 1024;
const DEFAULT_INLINE_LIMIT = 512 * 1024;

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

export interface SealsOptions {
  backend?: SealBackend;
  requireBackendLock?: boolean;
  artifactStore?: ArtifactStore;
  artifactDomain?: string;
  inlineLimitBytes?: number;
}

export const SEAL_ID_PATTERN = /^(?:D-[A-F0-9]{8}\.(?:proposal|receipt|thread|vote|votes|stale|rejected|source|route|review)|[a-f0-9]{64}\.(?:fence|attempt|done|output|rejected|cursor|vote|source|route))$/;
export const REPLACEABLE_SEAL_ID_PATTERN = /^(?:D-[A-F0-9]{8}\.(?:votes|receipt|route)|[a-f0-9]{64}\.(?:cursor|route))$/;
export const RETIRE_ID_PATTERN = /^[a-f0-9]{64}\.attempt$/;

function isArtifactEnvelope(value: unknown): value is { __detentArtifactRef: ArtifactRef } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 1 || keys[0] !== '__detentArtifactRef') return false;
  const ref = (value as Record<string, unknown>).__detentArtifactRef;
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) return false;
  const r = ref as Record<string, unknown>;
  return typeof r.sha256 === 'string' && /^[a-f0-9]{64}$/.test(r.sha256) &&
    typeof r.bytes === 'number' && Number.isSafeInteger(r.bytes) && r.bytes >= 0 &&
    typeof r.permissionDomain === 'string' && r.permissionDomain.length > 0 &&
    typeof r.binary === 'boolean';
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

// Write once. A crash before link leaves no visible record, a crash afterwards never replaces one.
export class Seals {
  private readonly backend?: SealBackend;
  private readonly requireBackendLock: boolean;
  private readonly artifactStore?: ArtifactStore;
  private readonly artifactDomain: string;
  private readonly inlineLimitBytes: number;

  constructor(private readonly dir: string | undefined, private readonly key: string, options: SealsOptions = {}) {
    if (key.length < 32) throw Error('UNSAFE_VAULT');
    this.backend = options.backend;
    this.requireBackendLock = options.requireBackendLock ?? false;
    this.artifactStore = options.artifactStore;
    this.artifactDomain = options.artifactDomain ?? 'seals';
    this.inlineLimitBytes = options.inlineLimitBytes ?? DEFAULT_INLINE_LIMIT;
    if (!Number.isSafeInteger(this.inlineLimitBytes) || this.inlineLimitBytes < 1024) {
      throw Error('INVALID_SEAL_LIMIT');
    }
    if (!this.backend) {
      if (!dir) throw Error('UNSAFE_VAULT');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const info = lstatSync(dir);
      if (!info.isDirectory() || info.mode & 0o077 || info.uid !== process.getuid?.())
        throw Error('UNSAFE_VAULT');
    }
  }

  sign(value: string) { return createHmac('sha256', this.key).update(value).digest('hex'); }

  private validateId(id: string) {
    if (!SEAL_ID_PATTERN.test(id)) throw Error('BAD_REFERENCE');
    return id;
  }

  private path(id: string) {
    this.validateId(id);
    if (!this.dir) throw Error('ASYNC_BACKEND_REQUIRED');
    return join(this.dir, id);
  }

  private encodeBody(id: string, data: unknown): string {
    const body = canonical(data);
    const bytes = Buffer.byteLength(body);
    const maxAllowed = id.endsWith('.proposal') || id.endsWith('.receipt') || this.artifactStore ? changeLimit : this.inlineLimitBytes;
    if (bytes > maxAllowed) throw Error('TOO_LARGE');
    if (this.artifactStore && bytes > this.inlineLimitBytes) {
      const ref = this.artifactStore.put(body, this.artifactDomain);
      return canonical({ __detentArtifactRef: ref });
    }
    return body;
  }

  private decodeBody<T>(id: string, body: string, mac: string): T {
    if (!equal(mac, this.sign(id + '\n' + body))) throw Error('SEAL_MISMATCH');
    const parsed: unknown = JSON.parse(body);
    if (isArtifactEnvelope(parsed)) {
      if (!this.artifactStore) throw Error('ARTIFACT_STORE_REQUIRED');
      const ref = parsed.__detentArtifactRef;
      const content = this.artifactStore.get(ref, this.artifactDomain);
      return freeze(JSON.parse(content.toString('utf8')) as T);
    }
    return freeze(parsed as T);
  }

  put(id: string, data: unknown) {
    if (this.backend) throw Error('ASYNC_BACKEND_REQUIRED');
    this.writeSync(id, data, false);
  }

  async putAsync(id: string, data: unknown): Promise<void> {
    this.validateId(id);
    if (!this.backend) {
      this.writeSync(id, data, false);
      return;
    }
    const body = this.encodeBody(id, data);
    const mac = this.sign(id + '\n' + body);
    await this.backend.putOnce(id, body, mac);
  }

  async putReplaceAsync(id: string, data: unknown): Promise<void> {
    if (!REPLACEABLE_SEAL_ID_PATTERN.test(id)) throw Error('BAD_REFERENCE');
    if (!this.backend) {
      this.writeSync(id, data, true);
      return;
    }
    if (!this.backend.putReplace) throw Error('SEAL_REPLACE_UNSUPPORTED');
    const body = this.encodeBody(id, data);
    const mac = this.sign(id + '\n' + body);
    await this.backend.putReplace(id, body, mac);
  }

  async voting<T>(id: string, run: (lease?: SealLockLease) => Promise<T>) {
    this.validateId(id + '.votes');
    if (this.backend) {
      if (this.backend.withLock) return this.backend.withLock(id + '.votes', run);
      if (this.requireBackendLock) throw Error('LOCK_REQUIRED');
      return run();
    }
    let result!: T;
    await exclusive(this.path(id + '.votes') + '.lock', this, async () => { result = await run(); });
    return result;
  }

  appendVote(id: string, vote: ApprovalVote) {
    if (this.backend) throw Error('ASYNC_BACKEND_REQUIRED');
    const name = id + '.votes';
    const prior = this.has(name) ? this.get<ApprovalVote[]>(name) : [];
    if (prior.some(v => v.approver === vote.approver || v.source === vote.source)) throw Error('DUPLICATE_APPROVER');
    const votes = [...prior, vote];
    this.writeSync(name, votes, true);
    return votes;
  }

  async appendVoteAsync(id: string, vote: ApprovalVote, lease?: SealLockLease): Promise<ApprovalVote[]> {
    const name = id + '.votes';
    this.validateId(name);
    if (!this.backend) return this.appendVote(id, vote);
    if (!this.backend.putReplace) throw Error('SEAL_REPLACE_UNSUPPORTED');
    const prior = await this.hasAsync(name) ? await this.getAsync<ApprovalVote[]>(name) : [];
    if (prior.some(v => v.approver === vote.approver || v.source === vote.source)) throw Error('DUPLICATE_APPROVER');
    const votes = [...prior, vote];
    const body = this.encodeBody(name, votes);
    const mac = this.sign(name + '\n' + body);
    lease?.assertHeld();
    await this.backend.putReplace(name, body, mac);
    return votes;
  }

  // The caller owns the exclusive scope lock and has proven the prior attempt had zero applied effect.
  retire(id: string) {
    if (this.backend) throw Error('ASYNC_BACKEND_REQUIRED');
    if (!RETIRE_ID_PATTERN.test(id)) throw Error('BAD_REFERENCE');
    try {
      unlinkSync(this.path(id));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  async retireAsync(id: string): Promise<void> {
    if (!RETIRE_ID_PATTERN.test(id)) throw Error('BAD_REFERENCE');
    if (!this.backend) {
      this.retire(id);
      return;
    }
    await this.backend.retire(id);
  }

  // The caller owns the exclusive scope lock. Only the signed high-water mark is replaceable.
  advance(scope: string, epoch: number) {
    if (this.backend) throw Error('ASYNC_BACKEND_REQUIRED');
    const id = scope + '.fence';
    const previous = this.has(id) ? this.get<number>(id) : 0;
    if (!Number.isSafeInteger(previous) || !Number.isSafeInteger(epoch) || epoch <= previous) throw Error('STALE_FENCE');
    this.writeSync(id, epoch, true);
  }

  async advanceAsync(scope: string, epoch: number): Promise<void> {
    const id = scope + '.fence';
    this.validateId(id);
    if (!this.backend) {
      this.advance(scope, epoch);
      return;
    }
    if (!Number.isSafeInteger(epoch) || epoch <= 0) throw Error('STALE_FENCE');
    const body = canonical(epoch);
    const mac = this.sign(id + '\n' + body);
    await this.backend.putFence(scope, epoch, body, mac);
  }

  private writeSync(id: string, data: unknown, replace: boolean) {
    const dest = this.path(id);
    const body = this.encodeBody(id, data);
    const temp = join(this.dir!, randomBytes(16).toString('hex'));
    writeFileSync(temp, this.sign(id + '\n' + body) + '\n' + body, { flag: 'wx', mode: 0o400, flush: true });
    if (replace) renameSync(temp, dest);
    else {
      try { linkSync(temp, dest); }
      finally { unlinkSync(temp); }
    }
    const fd = openSync(this.dir!, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }

  get<T>(id: string): T {
    if (this.backend) throw Error('ASYNC_BACKEND_REQUIRED');
    const raw = readFileSync(this.path(id), 'utf8');
    if (raw[64] !== '\n') throw Error('SEAL_MISMATCH');
    return this.decodeBody<T>(id, raw.slice(65), raw.slice(0, 64));
  }

  async getAsync<T>(id: string): Promise<T> {
    this.validateId(id);
    if (!this.backend) return this.get<T>(id);
    const record = await this.backend.get(id);
    if (!record) throw Object.assign(Error('SEAL_NOT_FOUND'), { code: 'ENOENT' });
    return this.decodeBody<T>(id, record.body, record.mac);
  }

  has(id: string) {
    if (this.backend) throw Error('ASYNC_BACKEND_REQUIRED');
    try { this.get(id); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }

  async hasAsync(id: string): Promise<boolean> {
    this.validateId(id);
    if (!this.backend) return this.has(id);
    if (this.backend.has) return this.backend.has(id);
    try { await this.getAsync(id); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
}

// A single trusted host owns this directory. Reap only a verifiably dead local owner.
// The second exclusive file prevents two waiters from unlinking a successor's lock.
async function exclusive(path: string, seals: Seals, run: () => Promise<void>) {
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

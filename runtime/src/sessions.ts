import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { classificationSchema, digest } from '../../effects/src/index.js';
import { decodeUtf8, encodeUtf8, fromMysqlUtcDatetime, safeNumber, unsignedBigInt,
  type MysqlClient, type MysqlExecutor } from '../../storage/src/index.js';
import { TurnBinding } from './auth.js';
import { storageRoot } from './paths.js';
import { captureSnapshot, hydrateSnapshot, type SnapshotKey, type SnapshotRow } from './session-snapshot.js';
import { emitTiming, safeReasonCode } from './telemetry.js';

export type RuntimeMode = 'lab' | 'hot-chat';
export interface SessionPaths {
  key: string;
  sessionId: string;
  workspace: string;
  sessionHome: string;
  tmpDir: string;
  mode: RuntimeMode;
}

function privateDir(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== dir) throw Error('SESSION_PATH_DENIED');
  chmodSync(dir, 0o700);
  return dir;
}

export function hasPersistedSession(sessionHome: string, sessionId: string) {
  if (!/^[\w-][\w.-]*$/.test(sessionId)) throw Error('INVALID_SESSION_ID');
  if (!lstatSync(sessionHome, { throwIfNoEntry: false })?.isDirectory()) return false;
  const sessions = join(sessionHome, 'sessions');
  if (!lstatSync(sessions, { throwIfNoEntry: false })?.isDirectory()) return false;
  return readdirSync(sessions, { withFileTypes: true }).some(project => {
    if (!project.isDirectory()) return false;
    const dir = join(sessions, project.name, sessionId);
    return lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() &&
      lstatSync(join(dir, 'session.v4.jsonl.zstd'), { throwIfNoEntry: false })?.isFile();
  });
}

export function assertCleanSession({ workspace, sessionHome }: SessionPaths) {
  // Node's recursive readdir can follow directory symlinks, including loops and host paths.
  const dirs = [workspace, sessionHome];
  for (const root of dirs) {
    if (!lstatSync(root).isDirectory()) throw Error('SESSION_PATH_DENIED');
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (['.env', '.credentials.yaml'].includes(entry.name.toLowerCase()))
        throw Error('UNEXPECTED_CREDENTIAL_FILE');
      if (entry.isDirectory()) dirs.push(join(root, entry.name));
    }
  }
}

export interface ActiveSession extends SessionPaths {
  leaseEpoch: number;
  snapshotVersion: number;
  verifyLease(): Promise<boolean>;
}

interface SessionTiming {
  event: 'session_timing';
  timestamp: string;
  acquireLeaseMs?: number;
  restoreMs?: number;
  flushMs?: number;
  reasonCode?: string;
}

export interface SessionManagerOptions {
  onTiming?: (timing: SessionTiming) => void;
  scratchRoot?: string;
  encryptionKey?: Uint8Array;
  encryptionKeyId?: string;
  leaseSeconds?: number;
  renewIntervalMs?: number;
  maxSnapshotBytes?: number;
  ownsClient?: boolean;
}

export function removeScratchDir(dir: string) {
  const dirs = [dir];
  for (const path of dirs) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) continue;
    chmodSync(path, 0o700);
    for (const entry of readdirSync(path, { withFileTypes: true }))
      if (entry.isDirectory()) dirs.push(join(path, entry.name));
  }
  rmSync(dir, { recursive: true, force: true });
}

export function sessionKey({ projectId, issueIid, trustDomain }: TurnBinding) {
  const slug = trustDomain.replace(/[^a-z0-9_-]/g, '-').slice(0, 64);
  return [projectId, issueIid, slug === trustDomain ? slug : slug + '-' + digest(trustDomain).slice(0,16)].join('-');
}

function identity(binding: TurnBinding) {
  const { projectId, issueIid, unitId, trustDomain, audienceLevel } = binding;
  return {
    domain: [projectId, issueIid, encodeUtf8(trustDomain, 1024)] as const,
    unitHash: createHash('sha256').update(JSON.stringify([projectId, issueIid, unitId])).digest(),
    level: classificationSchema.options.indexOf(audienceLevel),
  };
}

interface Lease {
  id: readonly unknown[];
  fence: readonly unknown[];
  epoch: number;
  row: SnapshotRow;
  version: number;
}

const scope = 'project_id=? AND issue_iid=? AND trust_domain=?';
const owned = scope + ' AND lease_owner=? AND lease_epoch=?';
const valid = owned + ' AND lease_until > UTC_TIMESTAMP(3)';
const release = 'UPDATE runtime_domains SET lease_owner=NULL, lease_until=NULL WHERE ' + owned;

function checkExpiry(binding: TurnBinding) {
  if (binding.exp * 1000 <= Date.now()) throw Error('EXPIRED_TURN_TOKEN');
}

// Every writer locks the unit before its shared domain, then the mode-specific snapshot.
async function lockBoundary(tx: MysqlExecutor, binding: TurnBinding) {
  const { projectId, issueIid, unitId, trustDomain } = binding;
  const { domain, unitHash, level } = identity(binding);
  await tx.execute(`INSERT INTO runtime_units (unit_hash, project_id, issue_iid, unit_id, trust_domain, classification)
    VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE unit_hash=unit_hash`,
  [unitHash, projectId, issueIid, encodeUtf8(unitId, 1024), domain[2], level]);
  const [unit] = await tx.query(`SELECT project_id, issue_iid, unit_id, trust_domain, classification
    FROM runtime_units WHERE unit_hash=? FOR UPDATE`, [unitHash]);
  if (safeNumber(unit.project_id) !== projectId || safeNumber(unit.issue_iid) !== issueIid ||
      decodeUtf8(unit.unit_id) !== unitId || decodeUtf8(unit.trust_domain) !== trustDomain ||
      safeNumber(unit.classification) > level) throw Error('TRUST_DOMAIN_ISOLATION_VIOLATION');

  await tx.execute(`INSERT INTO runtime_domains (project_id, issue_iid, trust_domain, classification)
    VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE classification=classification`, [...domain, level]);
  const [row] = await tx.query(`SELECT classification, lease_owner, lease_epoch, lease_until, UTC_TIMESTAMP(3) AS db_now
    FROM runtime_domains WHERE ${scope} FOR UPDATE`, domain);
  if (safeNumber(row.classification) > level) throw Error('TRUST_DOMAIN_ISOLATION_VIOLATION');
  if (row.lease_owner !== null && fromMysqlUtcDatetime(row.lease_until) > fromMysqlUtcDatetime(row.db_now))
    throw Error('SESSION_LEASE_HELD');
  checkExpiry(binding);
  await tx.execute('UPDATE runtime_units SET classification=GREATEST(classification, ?) WHERE unit_hash=?', [level, unitHash]);
  return { domain, level, epoch: safeNumber(unsignedBigInt(row.lease_epoch) + 1n) };
}

export class SessionManager {
  readonly #onTiming: SessionManagerOptions['onTiming'];
  readonly #client: MysqlClient;
  readonly #ownsClient: boolean;
  readonly #base: string;
  readonly #key?: SnapshotKey;
  readonly #leaseSeconds: number;
  readonly #interval: number;
  readonly #max: number;
  readonly #locks = new Map<string, Promise<void>>();

  constructor(client: MysqlClient, options: SessionManagerOptions = {}) {
    this.#onTiming = options.onTiming;
    this.#client = client;
    this.#ownsClient = options.ownsClient ?? false;
    this.#base = options.scratchRoot === undefined ? realpathSync(tmpdir()) : storageRoot(options.scratchRoot);
    this.#leaseSeconds = z.int().positive().parse(options.leaseSeconds ?? 45);
    this.#interval = z.int().positive().max(2_147_483_647).parse(options.renewIntervalMs ??
      Math.min(10_000, Math.floor(this.#leaseSeconds * 1000 / 3)));
    this.#max = z.int().positive().parse(options.maxSnapshotBytes ?? 4 * 1024 * 1024);
    if (options.encryptionKey !== undefined) {
      if (options.encryptionKey.byteLength !== 32) throw Error('INVALID_SESSION_ENCRYPTION_KEY');
      this.#key = { bytes: Buffer.from(options.encryptionKey),
        id: encodeUtf8(z.string().min(1).parse(options.encryptionKeyId ?? 'default'), 128) };
    } else if (options.encryptionKeyId !== undefined) throw Error('INVALID_SESSION_ENCRYPTION_KEY');
  }

  async close() {
    if (this.#ownsClient) await this.#client.close();
  }

  async verifyBoundary(input: TurnBinding) {
    const binding = TurnBinding.parse(input);
    checkExpiry(binding);
    await this.#client.transaction(async tx => {
      const { domain, level } = await lockBoundary(tx, binding);
      await tx.execute(`UPDATE runtime_domains SET classification=GREATEST(classification, ?) WHERE ${scope}`,
        [level, ...domain]);
    }, { retries: 5 });
  }

  async #acquire(binding: TurnBinding, mode: RuntimeMode, key: string): Promise<Lease> {
    const owner = randomBytes(16);
    return this.#client.transaction(async tx => {
      const { domain, level, epoch } = await lockBoundary(tx, binding);
      await tx.execute(`UPDATE runtime_domains SET classification=GREATEST(classification, ?), lease_owner=?,
        lease_epoch=?, lease_until=TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3)) WHERE ${scope}`,
      [level, owner, epoch, this.#leaseSeconds, ...domain]);
      const id = [...domain, mode];
      await tx.execute(`INSERT INTO runtime_sessions (project_id, issue_iid, trust_domain, runtime_mode, session_id, updated_at)
        VALUES (?,?,?,?,?,UTC_TIMESTAMP(3)) ON DUPLICATE KEY UPDATE updated_at=updated_at`, [...id, encodeUtf8(key, 256)]);
      const [row] = await tx.query<SnapshotRow>(`SELECT session_id, snapshot_format, snapshot_version, project_segment,
        session_log, child_logs, manifest, snapshot_digest, encryption_key_id FROM runtime_sessions
        WHERE ${scope} AND runtime_mode=? FOR UPDATE`, id);
      return { id, epoch, fence: [...domain, owner, epoch], row, version: safeNumber(row.snapshot_version) };
    }, { retries: 5 });
  }

  async runExclusive<T>(input: TurnBinding, mode: RuntimeMode, run: (session: ActiveSession) => Promise<T>): Promise<T> {
    const binding = TurnBinding.parse(input);
    checkExpiry(binding);
    const lock = JSON.stringify([binding.projectId, binding.issueIid, binding.trustDomain]);
    const previous = this.#locks.get(lock);
    const { promise, resolve } = Promise.withResolvers<void>();
    this.#locks.set(lock, promise);
    const timing: SessionTiming = { event: 'session_timing', timestamp: new Date().toISOString() };
    try {
      await previous;
      checkExpiry(binding);
      return await this.#turn(binding, mode, run, timing);
    } catch (error) {
      timing.reasonCode = safeReasonCode(error);
      throw error;
    } finally {
      resolve();
      if (this.#locks.get(lock) === promise) this.#locks.delete(lock);
      emitTiming(timing, this.#onTiming);
    }
  }

  #renew(fence: Lease['fence']) {
    let lost = false;
    let renewal: Promise<void> | undefined;
    const verifyLease = async () => !lost && (await this.#client.query(
      `SELECT 1 FROM runtime_domains WHERE ${valid}`, fence)).length === 1;
    const timer = setInterval(() => {
      renewal ??= this.#client.execute(`UPDATE runtime_domains SET lease_until=TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3))
        WHERE ${valid}`, [this.#leaseSeconds, ...fence])
        .then(({ affectedRows }) => { lost = affectedRows !== 1; })
        .catch(() => { lost = true; })
        .finally(() => { if (lost) clearInterval(timer); renewal = undefined; });
    }, this.#interval).unref();
    return {
      verifyLease,
      async stop() {
        clearInterval(timer);
        await renewal;
        if (lost) throw Error('SESSION_LEASE_LOST');
      },
    };
  }

  async #finish(binding: TurnBinding, paths: SessionPaths, { id, fence, row, version }: Lease) {
    const snapshot = captureSnapshot(paths, binding, version, row.snapshot_digest, this.#max, this.#key);
    if (!snapshot) {
      const result = await this.#client.execute(release + ' AND lease_until > UTC_TIMESTAMP(3)', fence);
      if (result.affectedRows !== 1) throw Error('SESSION_LEASE_LOST');
      return;
    }
    await this.#client.transaction(async tx => {
      const active = await tx.query(`SELECT 1 FROM runtime_domains WHERE ${valid} FOR UPDATE`, fence);
      if (active.length !== 1) throw Error('SESSION_LEASE_LOST');
      const result = await tx.execute(`UPDATE runtime_sessions SET snapshot_version=?, project_segment=?,
        session_log=?, child_logs=?, manifest=?, snapshot_digest=?, encryption_key_id=?, last_event_id=?,
        updated_at=UTC_TIMESTAMP(3) WHERE ${scope} AND runtime_mode=? AND snapshot_version=?`,
      [snapshot.next, snapshot.project, snapshot.main, snapshot.children, snapshot.manifest, snapshot.digest,
        snapshot.keyId, encodeUtf8(binding.triggerEventId, 1024), ...id, version]);
      if (result.affectedRows !== 1) throw Error('SESSION_SNAPSHOT_CONFLICT');
      if ((await tx.execute(release, fence)).affectedRows !== 1) throw Error('SESSION_LEASE_LOST');
    }, { retries: 5 });
  }

  async #turn<T>(binding: TurnBinding, mode: RuntimeMode, run: (session: ActiveSession) => Promise<T>, timing: SessionTiming) {
    const key = sessionKey(binding);
    const start = performance.now();
    const lease = await this.#acquire(binding, mode, key).finally(() => { timing.acquireLeaseMs = performance.now() - start; });
    let dir: string | undefined;
    let released = false;
    try {
      dir = mkdtempSync(join(this.#base, 'detent-turn-'));
      const base = privateDir(dir);
      const paths = { key, sessionId: key, mode, workspace: privateDir(join(base, 'workspace')),
        sessionHome: privateDir(join(base, 'session-home')), tmpDir: privateDir(join(base, 'tmp')) };
      const restore = performance.now();
      try {
        hydrateSnapshot(paths, binding, lease.row, lease.version, this.#max, this.#key);
        assertCleanSession(paths);
      } finally { timing.restoreMs = performance.now() - restore; }
      checkExpiry(binding);
      const renewal = this.#renew(lease.fence);
      try {
        return await run({ ...paths, leaseEpoch: lease.epoch, snapshotVersion: lease.version, verifyLease: renewal.verifyLease });
      } finally {
        await renewal.stop();
        const flush = performance.now();
        try { await this.#finish(binding, paths, lease); }
        finally { timing.flushMs = performance.now() - flush; }
        released = true;
      }
    } finally {
      try {
        // A failed restore or flush may still own the lease. Never touch a successor's claim.
        if (!released) await this.#client.execute(release, lease.fence);
      } finally { if (dir) removeScratchDir(dir); }
    }
  }
}

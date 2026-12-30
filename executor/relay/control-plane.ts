import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { decodeUtf8 as text, encodeUtf8, fromMysqlUtcDatetime as iso, isDuplicateKey, safeNumber,
  toMysqlUtcDatetime as dbTime, type MysqlClient, type MysqlExecutor as Tx } from '../../storage/src/index.ts';
import { canonical, changeLimit, REPLACEABLE_SEAL_ID_PATTERN, RETIRE_ID_PATTERN, SEAL_ID_PATTERN,
  type SealBackend, type SealLockLease } from '../seal.ts';

type Row = Record<string, unknown>;
interface ControlScope { readonly permissionDomain: string; readonly channel: string }
export interface ControlScopeFilter { readonly permissionDomain?: string; readonly channels?: readonly string[] }
export interface OutboxClaimFilter extends ControlScopeFilter {
  readonly onlyKinds?: readonly OutboxRecord['kind'][]; readonly excludeKinds?: readonly OutboxRecord['kind'][];
}
interface PendingRecord extends ControlScope {
  readonly attempts: number; readonly nextAttemptAt: string; readonly leaseOwner: string | null; readonly leaseUntil: string | null;
}
export interface OutboxRecord extends PendingRecord {
  readonly outboxId: string; readonly dedupKey: string; readonly caseId: string | null; readonly destination: string;
  readonly kind: 'reply' | 'running_note'; readonly payload: Record<string, unknown>; readonly state: 'PENDING' | 'SENT' | 'FAILED';
  readonly externalRef: string | null; readonly lastError: string | null;
}
export interface ReconcileJobRecord extends PendingRecord {
  readonly jobId: string; readonly effectId: string; readonly proposalId: string; readonly mode: 'lookup' | 'auto' | 'manual';
  readonly state: 'PENDING' | 'SETTLED' | 'EXPIRED'; readonly expiresAt: string; readonly lastOutcome: string | null;
}
export interface SessionWriterLease {
  readonly sessionKey: string; readonly writerOwner: string; readonly sessionWriterEpoch: number; readonly leaseUntil: string;
}
export interface ClaimedWebhook {
  readonly createdAt: string; readonly eventKey: string; readonly source: string; readonly payload: unknown; readonly attempts: number;
}

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const nullable = (v: unknown) => v === null ? null : text(v);
const safeError = (code: string) => code.replace(/[^\w.-]/g, '_').slice(0, 128);
const later = (now: string, ms: number) => new Date(Date.parse(now) + ms).toISOString();
function key(value: string, bytes = 128) {
  if (!value.trim()) throw Error('INVALID_CONTROL_KEY');
  return encodeUtf8(value, bytes);
}
function checkLease(ms: number) {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw Error('INVALID_LEASE');
}
const clock = async (tx: Tx) => iso((await tx.query('SELECT UTC_TIMESTAMP(3) AS ts'))[0].ts);
async function insert(tx: Tx, sql: string, params: unknown[]) {
  try {
    await tx.execute(sql, params);
    return true;
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    return false;
  }
}
async function checked(tx: Tx, error: string, sql: string, params: unknown[]) {
  if (!(await tx.execute(sql, params)).affectedRows) throw Error(error);
}
class ControlStore {
  constructor(protected readonly client: MysqlClient) {}
  protected write<T>(nowIso: string | undefined, work: (tx: Tx, time: string, now: string) => Promise<T>) {
    return this.client.transaction(async tx => {
      const now = nowIso === undefined ? await clock(tx) : iso(dbTime(nowIso));
      return work(tx, dbTime(now), now);
    }, { retries: 5 });
  }
}

function controlScope(filter?: ControlScopeFilter) {
  const params: unknown[] = [];
  let sql = '';
  if (filter?.permissionDomain !== undefined) {
    sql += ' AND permission_domain=?';
    params.push(key(filter.permissionDomain, 1024));
  }
  const list = (condition: string, values?: readonly string[]) => {
    if (!values) return;
    sql += values.length ? ` AND ${condition} (${values.map(() => '?').join(',')})` : ' AND FALSE';
    params.push(...values);
  };
  list('channel IN', filter?.channels);
  return { get sql() { return sql; }, params, list };
}
function pending(row: Row) {
  return { permissionDomain: text(row.permission_domain), channel: text(row.channel), attempts: safeNumber(row.attempts),
    nextAttemptAt: iso(row.next_attempt_at), leaseOwner: nullable(row.lease_owner),
    leaseUntil: row.lease_until === null ? null : iso(row.lease_until) };
}
function readOutbox(row: Row): OutboxRecord {
  return { outboxId: text(row.outbox_id), dedupKey: text(row.dedup_key), caseId: nullable(row.case_id), ...pending(row),
    destination: text(row.destination), kind: text(row.kind) as OutboxRecord['kind'], payload: JSON.parse(text(row.payload_json)),
    state: text(row.state) as OutboxRecord['state'], externalRef: nullable(row.external_ref), lastError: nullable(row.last_error) };
}
function readJob(row: Row): ReconcileJobRecord {
  return { jobId: text(row.job_id), effectId: text(row.effect_id), proposalId: text(row.proposal_id), ...pending(row),
    mode: text(row.mode) as ReconcileJobRecord['mode'], state: text(row.state) as ReconcileJobRecord['state'],
    expiresAt: iso(row.expires_at), lastOutcome: nullable(row.last_outcome) };
}

const available = "state='PENDING' AND (lease_until IS NULL OR lease_until<=?)";
const scopeKey = 'permission_domain=? AND channel=? AND ';
type Changes = [sql: string, ...values: unknown[]];
// Only the webhook key is composite. Apply its fixed scope to both selection and mutation.
class PendingQueue extends ControlStore {
  constructor(client: MysqlClient, private readonly table: string, private readonly id: string,
    private readonly name: string, protected readonly scope: readonly unknown[] = []) { super(client); }
  private get where() { return (this.scope.length ? scopeKey : '') + this.id + '=?'; }

  protected claim<T>(owner: string, ms: number, at: string | undefined, read: (row: Row) => T,
    filter?: ControlScopeFilter, kinds?: OutboxClaimFilter, source?: string) {
    checkLease(ms);
    if (kinds?.channels?.length === 0 || kinds?.onlyKinds?.length === 0) return Promise.resolve(undefined);
    if (source !== undefined) checkSource(source);
    return this.write(at, async (tx, time, now) => {
      const extra = controlScope(filter);
      extra.list('kind IN', kinds?.onlyKinds);
      if (kinds?.excludeKinds?.length) extra.list('kind NOT IN', kinds.excludeKinds);
      const [row] = await tx.query(`SELECT * FROM ${this.table} WHERE ${this.scope.length ? scopeKey : ''}
        ${available} AND next_attempt_at<=?${extra.sql}${source === undefined ? '' : ' AND source=?'}
        ORDER BY next_attempt_at, created_at, ${this.id} LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [...this.scope, time, time, ...extra.params, ...source === undefined ? [] : [source]]);
      if (!row) return;
      const until = later(now, ms), ids = [...this.scope, row[this.id]];
      await tx.execute(`UPDATE ${this.table} SET lease_owner=?, lease_until=?, attempts=attempts+1, updated_at=?
        WHERE ${this.where}`, [key(owner), dbTime(until), time, ...ids]);
      return read(this.scope.length ? row : (await tx.query(`SELECT * FROM ${this.table} WHERE ${this.where}`, ids))[0]);
    });
  }

  protected finish(id: string, owner: string, at: string | undefined,
    changes: (now: string, tx: Tx) => Changes | Promise<Changes>) {
    return this.write(at, async (tx, time, now) => {
      const [set, ...values] = await changes(now, tx);
      await checked(tx, `STALE_${this.name}_LEASE`, `UPDATE ${this.table} SET ${set}, lease_until=NULL, updated_at=?
        WHERE ${this.where} AND lease_owner=? AND state='PENDING' AND lease_until>?`,
      [...values, time, ...this.scope, key(id, this.scope.length ? 64 : 128), key(owner), time]);
    });
  }
  protected retry(id: string, owner: string, code: string, max: number, at?: string) {
    return this.finish(id, owner, at, async (now, tx): Promise<Changes> => {
      const [row] = await tx.query(`SELECT attempts FROM ${this.table} WHERE ${this.where} FOR UPDATE`,
        [...this.scope, key(id, this.scope.length ? 64 : 128)]);
      if (!row) throw Error(this.name + '_MISSING');
      const attempts = safeNumber(row.attempts), error = safeError(code);
      if (attempts >= max) return ["state='FAILED', last_error=?", error];
      const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempts, 10));
      return ['next_attempt_at=?, lease_owner=NULL, last_error=?', dbTime(later(now, delay)), error];
    });
  }
}

export class DeliveryOutbox extends PendingQueue {
  constructor(client: MysqlClient) { super(client, 'delivery_outbox', 'outbox_id', 'OUTBOX'); }
  enqueue(input: { dedupKey: string; caseId?: string; permissionDomain: string; channel: string; destination: string;
    kind: OutboxRecord['kind']; payload: Record<string, unknown>; nowIso?: string }) {
    return this.write(input.nowIso, async (tx, time) => {
      const id = randomUUID(), dedup = key(input.dedupKey, 256), raw = encodeUtf8(canonical(input.payload), 4 * 1024 * 1024);
      const caseId = input.caseId ? key(input.caseId) : null;
      if (caseId) {
        const [row] = await tx.query('SELECT permission_domain FROM cases WHERE case_id=?', [caseId]);
        if (!row || input.permissionDomain !== text(row.permission_domain)) throw Error('OUTBOX_SCOPE_MISMATCH');
      }
      const domain = key(input.permissionDomain, 1024);
      const inserted = await insert(tx, `INSERT INTO delivery_outbox
        (outbox_id,dedup_key,case_id,permission_domain,channel,destination,kind,payload_json,state,attempts,next_attempt_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'PENDING',0,?,?,?)`,
      [key(id), dedup, caseId, domain, input.channel, key(input.destination, 2048), input.kind, raw, time, time, time]);
      const [row] = await tx.query(`SELECT * FROM delivery_outbox WHERE ${scopeKey}dedup_key=?`, [domain, input.channel, dedup]);
      if (!row) throw Error('OUTBOX_MISSING');
      return { inserted, record: readOutbox(row) };
    });
  }
  claimNext(owner: string, leaseMs: number, nowIso?: string, filter?: OutboxClaimFilter) {
    return this.claim(owner, leaseMs, nowIso, readOutbox, filter, filter);
  }
  markSent(outboxId: string, owner: string, externalRef?: string, nowIso?: string) {
    return this.finish(outboxId, owner, nowIso, () =>
      ["state='SENT', external_ref=?, last_error=NULL", externalRef ? key(externalRef, 256) : null]);
  }
  markRetry(outboxId: string, owner: string, errorCode: string, maxAttempts = 8, nowIso?: string) {
    return this.retry(outboxId, owner, errorCode, maxAttempts, nowIso);
  }
}

function checkSource(source: string) {
  if (!/^[\w.-]{1,64}$/.test(source)) throw Error('INVALID_WEBHOOK_SOURCE');
}
export class MysqlWebhookInbox extends PendingQueue {
  constructor(client: MysqlClient, scope: ControlScope) {
    super(client, 'webhook_inbox', 'event_key', 'INBOX', [key(scope.permissionDomain, 1024), scope.channel]);
  }
  submit(eventKey: string, payload: unknown, nowIso?: string, source = 'webhook'): Promise<{ status: 'accepted' | 'duplicate' | 'conflict' }> {
    checkSource(source);
    const serialized = canonical(payload), hash = sha(serialized);
    return this.write(nowIso, async (tx, time) => {
      const ids = [...this.scope, key(eventKey, 64)];
      if (await insert(tx, `INSERT INTO webhook_inbox
        (permission_domain,channel,event_key,source,payload_hash,payload_json,state,attempts,next_attempt_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'PENDING',0,?,?,?)`, [...ids, source, key(hash, 64), encodeUtf8(serialized, 4 * 1024 * 1024), time, time, time]))
        return { status: 'accepted' as const };
      const [row] = await tx.query(`SELECT source, payload_hash FROM webhook_inbox WHERE ${scopeKey}event_key=?`, ids);
      return { status: row && text(row.payload_hash) === hash && String(row.source) === source ? 'duplicate' as const : 'conflict' as const };
    });
  }
  claimNext(owner: string, leaseMs: number, nowIso?: string, source?: string): Promise<ClaimedWebhook | undefined> {
    return this.claim(owner, leaseMs, nowIso, row => ({ eventKey: text(row.event_key), createdAt: iso(row.created_at),
      source: String(row.source), payload: JSON.parse(text(row.payload_json)), attempts: safeNumber(row.attempts) + 1 }),
    undefined, undefined, source);
  }
  markDone(eventKey: string, owner: string, conflict = false, nowIso?: string) {
    return this.finish(eventKey, owner, nowIso, () => ['state=?, last_error=NULL', conflict ? 'CONFLICT' : 'DELIVERED']);
  }
  markFailed(eventKey: string, owner: string, errorCode: string, maxAttempts = 8, nowIso?: string) {
    return this.retry(eventKey, owner, errorCode, maxAttempts, nowIso);
  }
}

export class ReconcileQueue extends PendingQueue {
  constructor(client: MysqlClient) { super(client, 'reconcile_jobs', 'job_id', 'RECONCILE'); }
  enqueue(input: { effectId: string; proposalId: string; permissionDomain: string; channel: string;
    mode: ReconcileJobRecord['mode']; expiresAt: string; nextAttemptAt?: string; nowIso?: string }) {
    return this.write(input.nowIso, async (tx, time) => {
      const first = input.nextAttemptAt ? dbTime(input.nextAttemptAt) : time, effect = key(input.effectId);
      const { permissionDomain, channel, proposalId } = input;
      const inserted = await insert(tx, `INSERT INTO reconcile_jobs
        (job_id,effect_id,proposal_id,permission_domain,channel,mode,state,attempts,next_attempt_at,expires_at,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'PENDING',0,?,?,?,?)`, [key(randomUUID()), effect, key(proposalId, 32),
        key(permissionDomain, 1024), channel, input.mode, first, dbTime(input.expiresAt), time, time]);
      const [row] = await tx.query('SELECT * FROM reconcile_jobs WHERE effect_id=?', [effect]);
      if (!row) throw Error('RECONCILE_JOB_MISSING');
      const job = readJob(row);
      if (job.permissionDomain !== permissionDomain || job.channel !== channel || job.proposalId !== proposalId)
        throw Error('RECONCILE_BINDING_MISMATCH');
      return { inserted, job };
    });
  }
  claimNext(owner: string, leaseMs: number, nowIso?: string, filter?: ControlScopeFilter) {
    return this.claim(owner, leaseMs, nowIso, readJob, filter);
  }
  settle(jobId: string, owner: string, outcome: string, state: 'SETTLED' | 'EXPIRED' = 'SETTLED', nowIso?: string) {
    return this.finish(jobId, owner, nowIso, () => ['state=?, last_outcome=?', state, outcome.slice(0, 32)]);
  }
  reschedule(jobId: string, owner: string, delayMs: number, outcome: string, nowIso?: string) {
    return this.finish(jobId, owner, nowIso, now =>
      ['next_attempt_at=?, last_outcome=?, lease_owner=NULL', dbTime(later(now, Math.max(100, delayMs))), outcome.slice(0, 32)]);
  }
  expireOverdue(nowIso?: string, limit = 64, filter?: ControlScopeFilter) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error('INVALID_POLL_LIMIT');
    return this.write(nowIso, async (tx, time) => {
      const scope = controlScope(filter);
      return (await tx.execute(`UPDATE reconcile_jobs SET state='EXPIRED', last_outcome='expired',
        lease_owner=NULL, lease_until=NULL, updated_at=? WHERE ${available} AND expires_at<=?${scope.sql}
        ORDER BY expires_at, job_id LIMIT ${limit}`, [time, time, time, ...scope.params])).affectedRows;
    });
  }
}

// Writer epochs are independent of wakeup generations and effect fences.
const writerKey = 'session_key=? AND writer_owner=? AND session_writer_epoch=?';
export class SessionWriterLeaseStore extends ControlStore {
  acquire(sessionKey: string, writerOwner: string, leaseMs: number, nowIso?: string,
    target?: { sessionId?: string; caseId?: string }): Promise<SessionWriterLease> {
    checkLease(leaseMs);
    return this.write(nowIso, async (tx, time, now) => {
      const id = key(sessionKey, 64);
      const [row] = await tx.query('SELECT * FROM session_writer_leases WHERE session_key=? FOR UPDATE', [id]);
      if (row && row.lease_until !== null && iso(row.lease_until) > now && text(row.writer_owner) !== writerOwner)
        throw Error('SESSION_WRITER_BUSY');
      const epoch = row ? safeNumber(row.session_writer_epoch) + 1 : 1, leaseUntil = later(now, leaseMs);
      const values = [key(writerOwner), epoch, dbTime(leaseUntil), time];
      if (row) await tx.execute(`UPDATE session_writer_leases SET writer_owner=?, session_writer_epoch=?,
        lease_until=?, updated_at=? WHERE session_key=?`, [...values, id]);
      else await tx.execute(`INSERT INTO session_writer_leases (session_key,writer_owner,session_writer_epoch,lease_until,updated_at)
        VALUES (?,?,?,?,?)`, [id, ...values]);
      await tx.execute(`UPDATE cases SET session_writer_epoch=GREATEST(session_writer_epoch, ?), updated_at=?
        WHERE ${target?.caseId ? 'case_id' : 'session_id'}=?`, [epoch, time, key(target?.caseId || (target?.sessionId ?? sessionKey))]);
      return { sessionKey, writerOwner, sessionWriterEpoch: epoch, leaseUntil };
    });
  }
  renew(sessionKey: string, writerOwner: string, epoch: number, leaseMs: number, nowIso?: string): Promise<SessionWriterLease> {
    checkLease(leaseMs);
    return this.write(nowIso, async (tx, time, now) => {
      const leaseUntil = later(now, leaseMs);
      await checked(tx, 'STALE_SESSION_LEASE', `UPDATE session_writer_leases SET lease_until=?, updated_at=?
        WHERE ${writerKey} AND lease_until>?`, [dbTime(leaseUntil), time, key(sessionKey, 64), key(writerOwner), epoch, time]);
      return { sessionKey, writerOwner, sessionWriterEpoch: epoch, leaseUntil };
    });
  }
  async verify(sessionKey: string, writerOwner: string, epoch: number, nowIso?: string): Promise<boolean> {
    const [row] = await this.client.query(`SELECT writer_owner, session_writer_epoch, lease_until, UTC_TIMESTAMP(3) AS now_ts
      FROM session_writer_leases WHERE session_key=?`, [key(sessionKey, 64)]);
    if (!row || row.lease_until === null) return false;
    const now = nowIso ? iso(dbTime(nowIso)) : iso(row.now_ts);
    return text(row.writer_owner) === writerOwner && safeNumber(row.session_writer_epoch) === epoch && iso(row.lease_until) > now;
  }
  release(sessionKey: string, writerOwner: string, epoch: number, nowIso?: string) {
    return this.write(nowIso, async (tx, time) => {
      await tx.execute(`UPDATE session_writer_leases SET lease_until=NULL, updated_at=? WHERE ${writerKey}`,
        [time, key(sessionKey, 64), key(writerOwner), epoch]);
    });
  }
}

async function cursor(tx: Tx, id: Buffer, scope: ControlScope, lock = false) {
  const [row] = await tx.query(`SELECT permission_domain, channel, cursor_value FROM control_cursors
    WHERE cursor_key=?${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (row && (text(row.permission_domain) !== scope.permissionDomain || text(row.channel) !== scope.channel))
    throw Error('CURSOR_SCOPE_MISMATCH');
  return row;
}
export class ScheduleFireStore extends ControlStore {
  claimFire(input: { projectId: string; scheduleId: string; scheduledFor: string; owner: string;
    permissionDomain: string; channel: string; nowIso?: string }) {
    const { permissionDomain, channel, projectId, scheduleId } = input, slot = dbTime(input.scheduledFor);
    const fireKey = sha([permissionDomain, channel, projectId, scheduleId, slot].join('\n'));
    return this.write(input.nowIso, async (tx, time) => {
      const claimed = await insert(tx, `INSERT INTO schedule_fires
        (fire_key,permission_domain,channel,project_id,schedule_id,scheduled_for,status,owner,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'CLAIMED',?,?,?)`, [key(fireKey, 64), key(permissionDomain, 1024), channel,
        key(projectId), key(scheduleId), slot, key(input.owner), time, time]);
      return { claimed, fireKey };
    });
  }
  async getCursor(cursorKey: string, scope: ControlScope): Promise<string | undefined> {
    const row = await cursor(this.client, key(cursorKey, 256), scope);
    if (row) return text(row.cursor_value);
  }
  setCursor(cursorKey: string, value: string, scope: ControlScope, nowIso?: string) {
    const id = key(cursorKey, 256), domain = key(scope.permissionDomain, 1024), data = encodeUtf8(value, 1024);
    return this.write(nowIso, async (tx, time) => {
      if (await cursor(tx, id, scope, true)) await tx.execute(
        'UPDATE control_cursors SET cursor_value=?, updated_at=? WHERE cursor_key=?', [data, time, id]);
      else await tx.execute('INSERT INTO control_cursors (cursor_key,permission_domain,channel,cursor_value,updated_at) VALUES (?,?,?,?,?)',
        [id, domain, scope.channel, data, time]);
    });
  }
  #finish(id: string, owner: string, at: string | undefined, change: () => Changes) {
    return this.write(at, (tx, time) => {
      const [set, value] = change();
      return checked(tx, 'STALE_SCHEDULE_FIRE', `UPDATE schedule_fires SET ${set}, updated_at=?
        WHERE fire_key=? AND owner=? AND status='CLAIMED'`, [value, time, key(id, 64), key(owner)]);
    });
  }
  markDispatched(fireKey: string, owner: string, caseId?: string, nowIso?: string) {
    return this.#finish(fireKey, owner, nowIso, () => ["status='DISPATCHED', case_id=?, last_error=NULL", caseId ? key(caseId) : null]);
  }
  markFailed(fireKey: string, owner: string, errorCode: string, nowIso?: string) {
    return this.#finish(fireKey, owner, nowIso, () => ["status='FAILED', last_error=?", safeError(errorCode)]);
  }
}

const sealInsert = `INSERT INTO control_seals (seal_id,mac,body_blob,version,created_at,updated_at)
  VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`;
const sealUpdate = 'UPDATE control_seals SET mac=?, body_blob=?, version=version+1, updated_at=UTC_TIMESTAMP(3) WHERE seal_id=?';
const sealRead = 'SELECT mac, body_blob FROM control_seals WHERE seal_id=?';
function sealKey(id: string, pattern = SEAL_ID_PATTERN) {
  if (!pattern.test(id)) throw Error('BAD_REFERENCE');
  return key(id);
}
export class MysqlSealStore implements SealBackend {
  constructor(private readonly client: MysqlClient) {}
  async #put(id: string, body: string, mac: string, replace: boolean) {
    const sealId = sealKey(id, replace ? REPLACEABLE_SEAL_ID_PATTERN : SEAL_ID_PATTERN);
    if (Buffer.byteLength(body) > changeLimit) throw Error('TOO_LARGE');
    const update = ' ON DUPLICATE KEY UPDATE mac=VALUES(mac), body_blob=VALUES(body_blob), version=version+1, updated_at=UTC_TIMESTAMP(3)';
    await this.client.execute(sealInsert + (replace ? update : ''), [sealId, key(mac, 64), encodeUtf8(body, changeLimit)]);
  }
  putOnce(id: string, body: string, mac: string) { return this.#put(id, body, mac, false); }
  putReplace(id: string, body: string, mac: string) { return this.#put(id, body, mac, true); }
  async get(id: string) {
    const [row] = await this.client.query(sealRead, [sealKey(id)]);
    if (row) return { body: text(row.body_blob), mac: text(row.mac) };
  }
  async has(id: string) {
    return !!(await this.client.query('SELECT 1 AS found FROM control_seals WHERE seal_id=?', [sealKey(id)]))[0];
  }
  async retire(id: string) {
    await this.client.execute('DELETE FROM control_seals WHERE seal_id=?', [sealKey(id, RETIRE_ID_PATTERN)]);
  }
  async list(prefix = '') {
    if (prefix.startsWith('lock:')) return [];
    const rows = await this.client.query(`SELECT seal_id FROM control_seals WHERE ${prefix ? 'seal_id LIKE ? AND ' : ''}
      seal_id NOT LIKE 'lock:%' ORDER BY seal_id`, prefix ? [key(prefix.replace(/[%_\\]/g, '\\$&') + '%', 129)] : []);
    return rows.map(row => text(row.seal_id));
  }
  putFence(scope: string, epoch: number, body: string, mac: string) {
    const id = sealKey(scope + '.fence');
    return this.client.transaction(async tx => {
      const [row] = await tx.query(sealRead + ' FOR UPDATE', [id]);
      const previous = row ? Number(JSON.parse(text(row.body_blob))) : 0;
      if (!Number.isSafeInteger(previous) || !Number.isSafeInteger(epoch) || epoch <= previous) throw Error('STALE_FENCE');
      const values = [key(mac, 64), encodeUtf8(body, 128)];
      if (row) await tx.execute(sealUpdate, [...values, id]);
      else await tx.execute(sealInsert, [id, ...values]);
    }, { retries: 5 });
  }
  async withLock<T>(lockKey: string, run: (lease?: SealLockLease) => Promise<T>): Promise<T> {
    const lockId = key('lock:' + sha(lockKey));
    const token = key(randomBytes(32).toString('hex'), 64);
    const leaseMs = 30_000;
    const deadline = Date.parse(await clock(this.client)) + leaseMs;
    const payload = (ms: number) => encodeUtf8(JSON.stringify({ expiresAtMs: ms + leaseMs }), 256);
    // Start the local budget before sampling database time, so round trips consume the lease.
    const localDeadline = () => performance.now() + Math.max(0, leaseMs - 1000);
    let expiresLocalMs = 0;
    for (;;) {
      const acquired = await this.client.transaction(async tx => {
        const [row] = await tx.query(sealRead + ' FOR UPDATE', [lockId]);
        expiresLocalMs = localDeadline();
        const now = Date.parse(await clock(tx));
        if (!row) return insert(tx, sealInsert, [lockId, token, payload(now)]);
        const { expiresAtMs } = JSON.parse(text(row.body_blob));
        if (typeof expiresAtMs === 'number' && expiresAtMs <= now) {
          return (await tx.execute(sealUpdate + ' AND mac=?', [token, payload(now), lockId, row.mac])).affectedRows > 0;
        }
        if (now >= deadline) throw Error('SCOPE_BUSY');
        return false;
      }, { retries: 5 });
      if (acquired) break;
      await delay(25);
    }

    const controller = new AbortController();
    const { signal } = controller;
    const lose = () => controller.abort(Error('SCOPE_LEASE_LOST'));
    const assertHeld = () => {
      if (performance.now() >= expiresLocalMs) lose();
      signal.throwIfAborted();
    };
    const watchExpiry = () => setTimeout(lose, Math.max(0, Math.ceil(expiresLocalMs - performance.now()))).unref();
    let expiry = watchExpiry();
    let renewing: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
      if (signal.aborted || renewing) return;
      renewing = this.client.transaction(async tx => {
        assertHeld();
        const nextExpiry = localDeadline();
        const now = Date.parse(await clock(tx));
        assertHeld();
        const res = await tx.execute(`UPDATE control_seals
          SET body_blob=?, version=version+1, updated_at=UTC_TIMESTAMP(3)
          WHERE seal_id=? AND mac=? AND updated_at > UTC_TIMESTAMP(3) - INTERVAL 30 SECOND`,
        [payload(now), lockId, token]);
        if (!res.affectedRows) lose();
        return nextExpiry;
      }, { retries: 5 }).then(nextExpiry => {
        // A delayed commit cannot revive a lease that already expired locally.
        assertHeld();
        expiresLocalMs = nextExpiry;
        clearTimeout(expiry);
        expiry = watchExpiry();
      }).catch(lose).finally(() => { renewing = undefined; });
    }, 10_000).unref();
    try {
      assertHeld();
      return await run({ signal, assertHeld });
    } finally {
      clearInterval(heartbeat);
      await renewing;
      clearTimeout(expiry);
      if (!signal.aborted) await this.client.execute('DELETE FROM control_seals WHERE seal_id=? AND mac=?', [lockId, token])
        .catch(() => console.warn('SCOPE_LEASE_RELEASE_FAILED'));
      else console.warn('SCOPE_LEASE_LOST');
    }
  }
}

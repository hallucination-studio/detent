import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  decodeUtf8, encodeUtf8, fromMysqlUtcDatetime, isDuplicateKey, safeNumber, toMysqlUtcDatetime,
  type MysqlClient, type MysqlExecutor,
} from '../../storage/src/index.ts';
import { canonical, changeLimit, REPLACEABLE_SEAL_ID_PATTERN, RETIRE_ID_PATTERN, SEAL_ID_PATTERN,
  type SealBackend, type SealLockLease } from '../seal.ts';

type Row = Record<string, unknown>;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function key(value: string, bytes = 128) {
  if (!value.trim()) throw Error('INVALID_CONTROL_KEY');
  return encodeUtf8(value, bytes);
}
const clock = async (tx: MysqlExecutor, nowIso?: string) => nowIso === undefined
  ? fromMysqlUtcDatetime((await tx.query('SELECT UTC_TIMESTAMP(3) AS ts'))[0].ts)
  : fromMysqlUtcDatetime(toMysqlUtcDatetime(nowIso));

const backoffMs = (attempts: number, baseMs = 1000, maxMs = 60_000) =>
  Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, Math.min(attempts, 10))));

export interface OutboxRecord {
  readonly outboxId: string;
  readonly dedupKey: string;
  readonly caseId: string | null;
  readonly permissionDomain: string;
  readonly channel: string;
  readonly destination: string;
  readonly kind: 'reply' | 'running_note';
  readonly payload: Record<string, unknown>;
  readonly state: 'PENDING' | 'SENT' | 'FAILED';
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly leaseOwner: string | null;
  readonly leaseUntil: string | null;
  readonly externalRef: string | null;
  readonly lastError: string | null;
}

export interface ControlScopeFilter {
  readonly permissionDomain?: string;
  readonly channels?: readonly string[];
}

export interface OutboxClaimFilter extends ControlScopeFilter {
  readonly onlyKinds?: readonly OutboxRecord['kind'][];
  readonly excludeKinds?: readonly OutboxRecord['kind'][];
}

function controlScope(filter?: ControlScopeFilter) {
  let sql = '';
  const params: unknown[] = [];
  if (filter?.permissionDomain !== undefined) {
    sql += ' AND permission_domain=?';
    params.push(key(filter.permissionDomain, 1024));
  }
  if (filter?.channels) {
    sql += filter.channels.length ? ` AND channel IN (${filter.channels.map(() => '?').join(',')})` : ' AND FALSE';
    params.push(...filter.channels);
  }
  return { sql, params };
}

export interface ReconcileJobRecord {
  readonly jobId: string;
  readonly effectId: string;
  readonly proposalId: string;
  readonly permissionDomain: string;
  readonly channel: string;
  readonly mode: 'lookup' | 'auto' | 'manual';
  readonly state: 'PENDING' | 'SETTLED' | 'EXPIRED';
  readonly attempts: number;
  readonly nextAttemptAt: string;
  readonly expiresAt: string;
  readonly leaseOwner: string | null;
  readonly leaseUntil: string | null;
  readonly lastOutcome: string | null;
}

export interface SessionWriterLease {
  readonly sessionKey: string;
  readonly writerOwner: string;
  readonly sessionWriterEpoch: number;
  readonly leaseUntil: string;
}

export class DeliveryOutbox {
  constructor(private readonly client: MysqlClient) {}

  #write<T>(work: (tx: MysqlExecutor) => Promise<T>) {
    return this.client.transaction(work, { retries: 5 });
  }

  enqueue(input: {
    dedupKey: string;
    caseId?: string;
    permissionDomain: string;
    channel: string;
    destination: string;
    kind: OutboxRecord['kind'];
    payload: Record<string, unknown>;
    nowIso?: string;
  }): Promise<{ inserted: boolean; record: OutboxRecord }> {
    return this.#write(async tx => {
      const now = await clock(tx, input.nowIso);
      const outboxId = randomUUID();
      const dedup = key(input.dedupKey, 256);
      const raw = encodeUtf8(canonical(input.payload), 4 * 1024 * 1024);
      const { permissionDomain } = input;
      if (input.caseId) {
        const [caseRow] = await tx.query('SELECT permission_domain FROM cases WHERE case_id=?', [key(input.caseId)]);
        if (!caseRow || permissionDomain !== decodeUtf8(caseRow.permission_domain)) throw Error('OUTBOX_SCOPE_MISMATCH');
      }
      const domainBytes = key(permissionDomain, 1024);
      let inserted = true;
      try {
        await tx.execute(`INSERT INTO delivery_outbox
          (outbox_id,dedup_key,case_id,permission_domain,channel,destination,kind,payload_json,state,attempts,next_attempt_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,'PENDING',0,?,?,?)`, [
          key(outboxId), dedup, input.caseId ? key(input.caseId) : null, domainBytes, input.channel,
          key(input.destination, 2048), input.kind, raw, toMysqlUtcDatetime(now),
          toMysqlUtcDatetime(now), toMysqlUtcDatetime(now),
        ]);
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        inserted = false;
      }
      const [row] = await tx.query('SELECT * FROM delivery_outbox WHERE permission_domain=? AND channel=? AND dedup_key=?',
        [domainBytes, input.channel, dedup]);
      if (!row) throw Error('OUTBOX_MISSING');
      return { inserted, record: readOutbox(row) };
    });
  }

  claimNext(owner: string, leaseMs: number, nowIso?: string, filter?: OutboxClaimFilter): Promise<OutboxRecord | undefined> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw Error('INVALID_LEASE');
    if (filter?.channels && !filter.channels.length) return Promise.resolve(undefined);
    if (filter?.onlyKinds && !filter.onlyKinds.length) return Promise.resolve(undefined);
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const nowDb = toMysqlUtcDatetime(now);
      const scope = controlScope(filter);
      let kindSql = '';
      const kindParams: unknown[] = [];
      if (filter?.onlyKinds?.length) {
        kindSql += ` AND kind IN (${filter.onlyKinds.map(() => '?').join(',')})`;
        kindParams.push(...filter.onlyKinds);
      }
      if (filter?.excludeKinds?.length) {
        kindSql += ` AND kind NOT IN (${filter.excludeKinds.map(() => '?').join(',')})`;
        kindParams.push(...filter.excludeKinds);
      }
      const [row] = await tx.query(`SELECT * FROM delivery_outbox
        WHERE state='PENDING' AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<=?)${scope.sql}${kindSql}
        ORDER BY next_attempt_at, created_at, outbox_id LIMIT 1 FOR UPDATE SKIP LOCKED`, [nowDb, nowDb, ...scope.params, ...kindParams]);
      if (!row) return;
      const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
      await tx.execute(`UPDATE delivery_outbox SET lease_owner=?, lease_until=?, attempts=attempts+1, updated_at=?
        WHERE outbox_id=?`, [key(owner), toMysqlUtcDatetime(leaseUntil), nowDb, row.outbox_id]);
      const [updated] = await tx.query('SELECT * FROM delivery_outbox WHERE outbox_id=?', [row.outbox_id]);
      return readOutbox(updated);
    });
  }

  markSent(outboxId: string, owner: string, externalRef?: string, nowIso?: string): Promise<void> {
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const res = await tx.execute(`UPDATE delivery_outbox
        SET state='SENT', external_ref=?, lease_until=NULL, last_error=NULL, updated_at=?
        WHERE outbox_id=? AND lease_owner=? AND state='PENDING' AND lease_until>?`,
      [externalRef ? key(externalRef, 256) : null, toMysqlUtcDatetime(now), key(outboxId), key(owner), toMysqlUtcDatetime(now)]);
      if (!res.affectedRows) throw Error('STALE_OUTBOX_LEASE');
    });
  }

  markRetry(outboxId: string, owner: string, errorCode: string, maxAttempts = 8, nowIso?: string): Promise<void> {
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const [row] = await tx.query('SELECT attempts FROM delivery_outbox WHERE outbox_id=? FOR UPDATE', [key(outboxId)]);
      if (!row) throw Error('OUTBOX_MISSING');
      const attempts = safeNumber(row.attempts);
      const safeErr = errorCode.replace(/[^\w.-]/g, '_').slice(0, 128);
      if (attempts >= maxAttempts) {
        const res = await tx.execute(`UPDATE delivery_outbox
          SET state='FAILED', lease_until=NULL, last_error=?, updated_at=?
          WHERE outbox_id=? AND lease_owner=? AND state='PENDING' AND lease_until>?`,
        [safeErr, toMysqlUtcDatetime(now), key(outboxId), key(owner), toMysqlUtcDatetime(now)]);
        if (!res.affectedRows) throw Error('STALE_OUTBOX_LEASE');
        return;
      }
      const nextAt = new Date(Date.parse(now) + backoffMs(attempts)).toISOString();
      const res = await tx.execute(`UPDATE delivery_outbox
        SET next_attempt_at=?, lease_owner=NULL, lease_until=NULL, last_error=?, updated_at=?
        WHERE outbox_id=? AND lease_owner=? AND state='PENDING' AND lease_until>?`,
      [toMysqlUtcDatetime(nextAt), safeErr, toMysqlUtcDatetime(now), key(outboxId), key(owner), toMysqlUtcDatetime(now)]);
      if (!res.affectedRows) throw Error('STALE_OUTBOX_LEASE');
    });
  }
}

function readOutbox(row: Row): OutboxRecord {
  return {
    outboxId: decodeUtf8(row.outbox_id),
    dedupKey: decodeUtf8(row.dedup_key),
    caseId: row.case_id === null ? null : decodeUtf8(row.case_id),
    permissionDomain: decodeUtf8(row.permission_domain),
    channel: decodeUtf8(row.channel),
    destination: decodeUtf8(row.destination),
    kind: decodeUtf8(row.kind) as OutboxRecord['kind'],
    payload: JSON.parse(decodeUtf8(row.payload_json)),
    state: decodeUtf8(row.state) as OutboxRecord['state'],
    attempts: safeNumber(row.attempts),
    nextAttemptAt: fromMysqlUtcDatetime(row.next_attempt_at),
    leaseOwner: row.lease_owner === null ? null : decodeUtf8(row.lease_owner),
    leaseUntil: row.lease_until === null ? null : fromMysqlUtcDatetime(row.lease_until),
    externalRef: row.external_ref === null ? null : decodeUtf8(row.external_ref),
    lastError: row.last_error === null ? null : decodeUtf8(row.last_error),
  };
}

interface ControlScope {
  readonly permissionDomain: string;
  readonly channel: string;
}

export interface ClaimedWebhook {
  readonly createdAt: string;
  readonly eventKey: string;
  readonly source: string;
  readonly payload: unknown;
  readonly attempts: number;
}

export class MysqlWebhookInbox {
  private readonly scope: readonly [Buffer, string];

  constructor(private readonly client: MysqlClient, scope: ControlScope) {
    this.scope = [key(scope.permissionDomain, 1024), scope.channel];
  }

  #write<T>(work: (tx: MysqlExecutor) => Promise<T>) {
    return this.client.transaction(work, { retries: 5 });
  }

  submit(eventKey: string, payload: unknown, nowIso?: string, source = 'webhook'): Promise<{ status: 'accepted' | 'duplicate' | 'conflict' }> {
    if (!/^[\w.-]{1,64}$/.test(source)) throw Error('INVALID_WEBHOOK_SOURCE');
    const serialized = canonical(payload);
    const hash = sha(serialized);
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const k = key(eventKey, 64);
      const h = key(hash, 64);
      try {
        await tx.execute(`INSERT INTO webhook_inbox
          (permission_domain,channel,event_key,source,payload_hash,payload_json,state,attempts,next_attempt_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,'PENDING',0,?,?,?)`, [
          ...this.scope, k, source, h, encodeUtf8(serialized, 4 * 1024 * 1024),
          toMysqlUtcDatetime(now), toMysqlUtcDatetime(now), toMysqlUtcDatetime(now),
        ]);
        return { status: 'accepted' as const };
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        const [row] = await tx.query('SELECT source, payload_hash, state FROM webhook_inbox WHERE permission_domain=? AND channel=? AND event_key=?', [...this.scope, k]);
        if (!row || decodeUtf8(row.payload_hash) !== hash || String(row.source) !== source) {
          return { status: 'conflict' as const };
        }
        return { status: 'duplicate' as const };
      }
    });
  }

  claimNext(owner: string, leaseMs: number, nowIso?: string, source?: string): Promise<ClaimedWebhook | undefined> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw Error('INVALID_LEASE');
    if (source !== undefined && !/^[\w.-]{1,64}$/.test(source)) throw Error('INVALID_WEBHOOK_SOURCE');
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const cond = source === undefined ? '' : 'AND source=? ';
      const params = source === undefined
        ? [toMysqlUtcDatetime(now), toMysqlUtcDatetime(now)]
        : [toMysqlUtcDatetime(now), toMysqlUtcDatetime(now), source];
      const [row] = await tx.query(`SELECT * FROM webhook_inbox
        WHERE permission_domain=? AND channel=? AND state='PENDING' AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<=?) ${cond}
        ORDER BY next_attempt_at, created_at, event_key LIMIT 1 FOR UPDATE SKIP LOCKED`, [...this.scope, ...params]);
      if (!row) return;
      const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
      await tx.execute(`UPDATE webhook_inbox SET lease_owner=?, lease_until=?, attempts=attempts+1, updated_at=?
        WHERE permission_domain=? AND channel=? AND event_key=?`, [key(owner), toMysqlUtcDatetime(leaseUntil), toMysqlUtcDatetime(now), ...this.scope, row.event_key]);
      return {
        eventKey: decodeUtf8(row.event_key),
        createdAt: fromMysqlUtcDatetime(row.created_at),
        source: String(row.source),
        payload: JSON.parse(decodeUtf8(row.payload_json)),
        attempts: safeNumber(row.attempts) + 1,
      };
    });
  }

  markDone(eventKey: string, owner: string, conflict = false, nowIso?: string): Promise<void> {
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const state = conflict ? 'CONFLICT' : 'DELIVERED';
      const res = await tx.execute(`UPDATE webhook_inbox SET state=?, lease_until=NULL, last_error=NULL, updated_at=?
        WHERE permission_domain=? AND channel=? AND event_key=? AND lease_owner=? AND state='PENDING' AND lease_until>?`,
      [state, toMysqlUtcDatetime(now), ...this.scope, key(eventKey, 64), key(owner), toMysqlUtcDatetime(now)]);
      if (!res.affectedRows) throw Error('STALE_INBOX_LEASE');
    });
  }

  markFailed(eventKey: string, owner: string, errorCode: string, maxAttempts = 8, nowIso?: string): Promise<void> {
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const k = key(eventKey, 64);
      const [row] = await tx.query('SELECT attempts FROM webhook_inbox WHERE permission_domain=? AND channel=? AND event_key=? FOR UPDATE', [...this.scope, k]);
      if (!row) throw Error('INBOX_MISSING');
      const attempts = safeNumber(row.attempts);
      const safeErr = errorCode.replace(/[^\w.-]/g, '_').slice(0, 128);
      if (attempts >= maxAttempts) {
        const res = await tx.execute(`UPDATE webhook_inbox
          SET state='FAILED', lease_until=NULL, last_error=?, updated_at=?
          WHERE permission_domain=? AND channel=? AND event_key=? AND lease_owner=? AND state='PENDING' AND lease_until>?`,
        [safeErr, toMysqlUtcDatetime(now), ...this.scope, k, key(owner), toMysqlUtcDatetime(now)]);
        if (!res.affectedRows) throw Error('STALE_INBOX_LEASE');
        return;
      }
      const nextAt = new Date(Date.parse(now) + backoffMs(attempts)).toISOString();
      const res = await tx.execute(`UPDATE webhook_inbox
        SET next_attempt_at=?, lease_owner=NULL, lease_until=NULL, last_error=?, updated_at=?
        WHERE permission_domain=? AND channel=? AND event_key=? AND lease_owner=? AND state='PENDING' AND lease_until>?`,
      [toMysqlUtcDatetime(nextAt), safeErr, toMysqlUtcDatetime(now), ...this.scope, k, key(owner), toMysqlUtcDatetime(now)]);
      if (!res.affectedRows) throw Error('STALE_INBOX_LEASE');
    });
  }
}

export class ReconcileQueue {
  constructor(private readonly client: MysqlClient) {}

  #write<T>(work: (tx: MysqlExecutor) => Promise<T>) {
    return this.client.transaction(work, { retries: 5 });
  }

  enqueue(input: {
    effectId: string;
    proposalId: string;
    permissionDomain: string;
    channel: string;
    mode: ReconcileJobRecord['mode'];
    expiresAt: string;
    nextAttemptAt?: string;
    nowIso?: string;
  }): Promise<{ inserted: boolean; job: ReconcileJobRecord }> {
    return this.#write(async tx => {
      const now = await clock(tx, input.nowIso);
      const firstRun = input.nextAttemptAt ? toMysqlUtcDatetime(input.nextAttemptAt) : toMysqlUtcDatetime(now);
      const effect = key(input.effectId, 128);
      const { permissionDomain, channel } = input;
      let inserted = true;
      try {
        await tx.execute(`INSERT INTO reconcile_jobs
          (job_id,effect_id,proposal_id,permission_domain,channel,mode,state,attempts,next_attempt_at,expires_at,created_at,updated_at)
          VALUES (?,?,?,?,?,?,'PENDING',0,?,?,?,?)`, [
          key(randomUUID()), effect, key(input.proposalId, 32), key(permissionDomain, 1024), channel, input.mode,
          firstRun, toMysqlUtcDatetime(input.expiresAt),
          toMysqlUtcDatetime(now), toMysqlUtcDatetime(now),
        ]);
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        inserted = false;
      }
      const [row] = await tx.query('SELECT * FROM reconcile_jobs WHERE effect_id=?', [effect]);
      if (!row) throw Error('RECONCILE_JOB_MISSING');
      const job = readReconcileJob(row);
      if (job.permissionDomain !== permissionDomain || job.channel !== channel || job.proposalId !== input.proposalId)
        throw Error('RECONCILE_BINDING_MISMATCH');
      return { inserted, job };
    });
  }

  claimNext(owner: string, leaseMs: number, nowIso?: string, filter?: ControlScopeFilter): Promise<ReconcileJobRecord | undefined> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw Error('INVALID_LEASE');
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const scope = controlScope(filter);
      const [row] = await tx.query(`SELECT * FROM reconcile_jobs
        WHERE state='PENDING' AND next_attempt_at<=? AND (lease_until IS NULL OR lease_until<=?)${scope.sql}
        ORDER BY next_attempt_at, created_at, job_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [toMysqlUtcDatetime(now), toMysqlUtcDatetime(now), ...scope.params]);
      if (!row) return;
      const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
      await tx.execute(`UPDATE reconcile_jobs SET lease_owner=?, lease_until=?, attempts=attempts+1, updated_at=?
        WHERE job_id=?`, [key(owner), toMysqlUtcDatetime(leaseUntil), toMysqlUtcDatetime(now), row.job_id]);
      const [updated] = await tx.query('SELECT * FROM reconcile_jobs WHERE job_id=?', [row.job_id]);
      return readReconcileJob(updated);
    });
  }

  settle(jobId: string, owner: string, outcome: string, state: 'SETTLED' | 'EXPIRED' = 'SETTLED', nowIso?: string): Promise<void> {
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const res = await tx.execute(`UPDATE reconcile_jobs
        SET state=?, last_outcome=?, lease_until=NULL, updated_at=?
        WHERE job_id=? AND lease_owner=? AND state='PENDING' AND lease_until>?`,
      [state, outcome.slice(0, 32), toMysqlUtcDatetime(now), key(jobId), key(owner), toMysqlUtcDatetime(now)]);
      if (!res.affectedRows) throw Error('STALE_RECONCILE_LEASE');
    });
  }

  reschedule(jobId: string, owner: string, delayMs: number, outcome: string, nowIso?: string): Promise<void> {
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const nextAt = new Date(Date.parse(now) + Math.max(100, delayMs)).toISOString();
      const res = await tx.execute(`UPDATE reconcile_jobs
        SET next_attempt_at=?, last_outcome=?, lease_owner=NULL, lease_until=NULL, updated_at=?
        WHERE job_id=? AND lease_owner=? AND state='PENDING' AND lease_until>?`,
      [toMysqlUtcDatetime(nextAt), outcome.slice(0, 32), toMysqlUtcDatetime(now), key(jobId), key(owner), toMysqlUtcDatetime(now)]);
      if (!res.affectedRows) throw Error('STALE_RECONCILE_LEASE');
    });
  }

  expireOverdue(nowIso?: string, limit = 64, filter?: ControlScopeFilter): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error('INVALID_POLL_LIMIT');
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const scope = controlScope(filter);
      const res = await tx.execute(`UPDATE reconcile_jobs
        SET state='EXPIRED', last_outcome='expired', lease_owner=NULL, lease_until=NULL, updated_at=?
        WHERE state='PENDING' AND expires_at<=? AND (lease_until IS NULL OR lease_until<=?)${scope.sql}
        ORDER BY expires_at, job_id LIMIT ${limit}`,
      [toMysqlUtcDatetime(now), toMysqlUtcDatetime(now), toMysqlUtcDatetime(now), ...scope.params]);
      return res.affectedRows;
    });
  }
}

function readReconcileJob(row: Row): ReconcileJobRecord {
  return {
    jobId: decodeUtf8(row.job_id),
    effectId: decodeUtf8(row.effect_id),
    proposalId: decodeUtf8(row.proposal_id),
    permissionDomain: decodeUtf8(row.permission_domain),
    channel: decodeUtf8(row.channel),
    mode: decodeUtf8(row.mode) as ReconcileJobRecord['mode'],
    state: decodeUtf8(row.state) as ReconcileJobRecord['state'],
    attempts: safeNumber(row.attempts),
    nextAttemptAt: fromMysqlUtcDatetime(row.next_attempt_at),
    expiresAt: fromMysqlUtcDatetime(row.expires_at),
    leaseOwner: row.lease_owner === null ? null : decodeUtf8(row.lease_owner),
    leaseUntil: row.lease_until === null ? null : fromMysqlUtcDatetime(row.lease_until),
    lastOutcome: row.last_outcome === null ? null : decodeUtf8(row.last_outcome),
  };
}

/**
 * Separate monotonic `session_writer_epoch` lease store.
 * Synchronizes `cases.session_writer_epoch` monotonically in the same transaction.
 * Kept strictly distinct from `wakeup_lease_generation` (`inbox_wakeups.generation`)
 * and `effect_fencing_epoch` (clearinghouse ledger).
 */
export class SessionWriterLeaseStore {
  constructor(private readonly client: MysqlClient) {}

  #write<T>(work: (tx: MysqlExecutor) => Promise<T>) {
    return this.client.transaction(work, { retries: 5 });
  }

  acquire(
    sessionKey: string,
    writerOwner: string,
    leaseMs: number,
    nowIso?: string,
    target?: { sessionId?: string; caseId?: string },
  ): Promise<SessionWriterLease> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw Error('INVALID_LEASE');
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const k = key(sessionKey, 64);
      const [row] = await tx.query('SELECT * FROM session_writer_leases WHERE session_key=? FOR UPDATE', [k]);
      if (row && row.lease_until !== null && fromMysqlUtcDatetime(row.lease_until) > now &&
          decodeUtf8(row.writer_owner) !== writerOwner) {
        throw Error('SESSION_WRITER_BUSY');
      }
      const nextEpoch = row ? safeNumber(row.session_writer_epoch) + 1 : 1;
      const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
      if (!row) {
        await tx.execute(`INSERT INTO session_writer_leases
          (session_key,writer_owner,session_writer_epoch,lease_until,updated_at) VALUES (?,?,?,?,?)`,
        [k, key(writerOwner), nextEpoch, toMysqlUtcDatetime(leaseUntil), toMysqlUtcDatetime(now)]);
      } else {
        await tx.execute(`UPDATE session_writer_leases
          SET writer_owner=?, session_writer_epoch=?, lease_until=?, updated_at=? WHERE session_key=?`,
        [key(writerOwner), nextEpoch, toMysqlUtcDatetime(leaseUntil), toMysqlUtcDatetime(now), k]);
      }
      if (target?.caseId) {
        await tx.execute(`UPDATE cases
          SET session_writer_epoch=GREATEST(session_writer_epoch, ?), updated_at=?
          WHERE case_id=?`,
        [nextEpoch, toMysqlUtcDatetime(now), key(target.caseId)]);
      } else {
        await tx.execute(`UPDATE cases
          SET session_writer_epoch=GREATEST(session_writer_epoch, ?), updated_at=?
          WHERE session_id=?`,
        [nextEpoch, toMysqlUtcDatetime(now), key(target?.sessionId ?? sessionKey)]);
      }
      return { sessionKey, writerOwner, sessionWriterEpoch: nextEpoch, leaseUntil };
    });
  }

  renew(sessionKey: string, writerOwner: string, epoch: number, leaseMs: number, nowIso?: string): Promise<SessionWriterLease> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw Error('INVALID_LEASE');
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
      const res = await tx.execute(`UPDATE session_writer_leases
        SET lease_until=?, updated_at=?
        WHERE session_key=? AND writer_owner=? AND session_writer_epoch=? AND lease_until>?`,
      [toMysqlUtcDatetime(leaseUntil), toMysqlUtcDatetime(now), key(sessionKey, 64), key(writerOwner), epoch, toMysqlUtcDatetime(now)]);
      if (!res.affectedRows) throw Error('STALE_SESSION_LEASE');
      return { sessionKey, writerOwner, sessionWriterEpoch: epoch, leaseUntil };
    });
  }

  async verify(sessionKey: string, writerOwner: string, epoch: number, nowIso?: string): Promise<boolean> {
    const [row] = await this.client.query(
      'SELECT writer_owner, session_writer_epoch, lease_until, UTC_TIMESTAMP(3) AS now_ts FROM session_writer_leases WHERE session_key=?',
      [key(sessionKey, 64)],
    );
    if (!row || row.lease_until === null) return false;
    const now = nowIso ? fromMysqlUtcDatetime(toMysqlUtcDatetime(nowIso)) : fromMysqlUtcDatetime(row.now_ts);
    return decodeUtf8(row.writer_owner) === writerOwner &&
      safeNumber(row.session_writer_epoch) === epoch &&
      fromMysqlUtcDatetime(row.lease_until) > now;
  }

  release(sessionKey: string, writerOwner: string, epoch: number, nowIso?: string): Promise<void> {
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      await tx.execute(`UPDATE session_writer_leases SET lease_until=NULL, updated_at=?
        WHERE session_key=? AND writer_owner=? AND session_writer_epoch=?`,
      [toMysqlUtcDatetime(now), key(sessionKey, 64), key(writerOwner), epoch]);
    });
  }
}

/**
 * Multi-replica cron fire deduplication backed by `schedule_fires`.
 */
export class ScheduleFireStore {
  constructor(private readonly client: MysqlClient) {}

  #write<T>(work: (tx: MysqlExecutor) => Promise<T>) {
    return this.client.transaction(work, { retries: 5 });
  }

  claimFire(input: {
    projectId: string;
    scheduleId: string;
    scheduledFor: string;
    owner: string;
    permissionDomain: string;
    channel: string;
    nowIso?: string;
  }): Promise<{ claimed: boolean; fireKey: string }> {
    const { permissionDomain, channel } = input;
    const slot = toMysqlUtcDatetime(input.scheduledFor);
    const fireKey = sha(permissionDomain + '\n' + channel + '\n' + input.projectId + '\n' + input.scheduleId + '\n' + slot);
    return this.#write(async tx => {
      const now = await clock(tx, input.nowIso);
      try {
        await tx.execute(`INSERT INTO schedule_fires
          (fire_key,permission_domain,channel,project_id,schedule_id,scheduled_for,status,owner,created_at,updated_at)
          VALUES (?,?,?,?,?,?,'CLAIMED',?,?,?)`,
        [key(fireKey, 64), key(permissionDomain, 1024), channel, key(input.projectId), key(input.scheduleId), slot,
          key(input.owner), toMysqlUtcDatetime(now), toMysqlUtcDatetime(now)]);
        return { claimed: true, fireKey };
      } catch (err) {
        if (!isDuplicateKey(err)) throw err;
        return { claimed: false, fireKey };
      }
    });
  }

  async getCursor(
    cursorKey: string,
    scope: ControlScope,
  ): Promise<string | undefined> {
    const [row] = await this.client.query(
      'SELECT permission_domain, channel, cursor_value FROM control_cursors WHERE cursor_key=?',
      [key(cursorKey, 256)],
    );
    if (!row) return undefined;
    if (decodeUtf8(row.permission_domain) !== scope.permissionDomain) {
      throw Error('CURSOR_SCOPE_MISMATCH');
    }
    if (decodeUtf8(row.channel) !== scope.channel) {
      throw Error('CURSOR_SCOPE_MISMATCH');
    }
    return decodeUtf8(row.cursor_value);
  }

  setCursor(
    cursorKey: string,
    value: string,
    scope: ControlScope,
    nowIso?: string,
  ): Promise<void> {
    const { permissionDomain, channel } = scope;
    const k = key(cursorKey, 256);
    const domainBytes = key(permissionDomain, 1024);
    const valBytes = encodeUtf8(value, 1024);
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const [existing] = await tx.query(
        'SELECT permission_domain, channel FROM control_cursors WHERE cursor_key=? FOR UPDATE',
        [k],
      );
      if (existing && (decodeUtf8(existing.permission_domain) !== permissionDomain || decodeUtf8(existing.channel) !== channel)) {
        throw Error('CURSOR_SCOPE_MISMATCH');
      }
      if (!existing) {
        await tx.execute(`INSERT INTO control_cursors (cursor_key,permission_domain,channel,cursor_value,updated_at)
          VALUES (?,?,?,?,?)`, [k, domainBytes, channel, valBytes, toMysqlUtcDatetime(now)]);
      } else {
        await tx.execute('UPDATE control_cursors SET cursor_value=?, updated_at=? WHERE cursor_key=?',
          [valBytes, toMysqlUtcDatetime(now), k]);
      }
    });
  }

  markDispatched(fireKey: string, owner: string, caseId?: string, nowIso?: string): Promise<void> {
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const res = await tx.execute(`UPDATE schedule_fires
        SET status='DISPATCHED', case_id=?, last_error=NULL, updated_at=?
        WHERE fire_key=? AND owner=? AND status='CLAIMED'`,
      [caseId ? key(caseId) : null, toMysqlUtcDatetime(now), key(fireKey, 64), key(owner)]);
      if (!res.affectedRows) throw Error('STALE_SCHEDULE_FIRE');
    });
  }

  markFailed(fireKey: string, owner: string, errorCode: string, nowIso?: string): Promise<void> {
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const safeErr = errorCode.replace(/[^\w.-]/g, '_').slice(0, 128);
      const res = await tx.execute(`UPDATE schedule_fires
        SET status='FAILED', last_error=?, updated_at=?
        WHERE fire_key=? AND owner=? AND status='CLAIMED'`,
      [safeErr, toMysqlUtcDatetime(now), key(fireKey, 64), key(owner)]);
      if (!res.affectedRows) throw Error('STALE_SCHEDULE_FIRE');
    });
  }
}

const LOCK_PREFIX = 'lock:';

/**
 * MySQL-backed `SealBackend` implementation matching write-once, replaceable votes,
 * monotonic fence, and distributed lock invariants for `Seals`.
 * Signing, verification, canonicalization, and ArtifactStore offloading stay inside `Seals`.
 */
export class MysqlSealStore implements SealBackend {
  constructor(private readonly client: MysqlClient) {}

  private checkId(id: string) {
    if (!SEAL_ID_PATTERN.test(id)) throw Error('BAD_REFERENCE');
    return key(id, 128);
  }

  async putOnce(id: string, body: string, mac: string): Promise<void> {
    const sealId = this.checkId(id);
    if (Buffer.byteLength(body) > changeLimit) throw Error('TOO_LARGE');
    await this.client.execute(`INSERT INTO control_seals (seal_id,mac,body_blob,version,created_at,updated_at)
      VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
    [sealId, key(mac, 64), encodeUtf8(body, changeLimit)]);
  }

  async putReplace(id: string, body: string, mac: string): Promise<void> {
    if (!REPLACEABLE_SEAL_ID_PATTERN.test(id)) throw Error('BAD_REFERENCE');
    const sealId = key(id, 128);
    if (Buffer.byteLength(body) > changeLimit) throw Error('TOO_LARGE');
    await this.client.execute(`INSERT INTO control_seals (seal_id,mac,body_blob,version,created_at,updated_at)
      VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))
      ON DUPLICATE KEY UPDATE mac=VALUES(mac), body_blob=VALUES(body_blob), version=version+1, updated_at=UTC_TIMESTAMP(3)`,
    [sealId, key(mac, 64), encodeUtf8(body, changeLimit)]);
  }

  async get(id: string): Promise<{ body: string; mac: string } | undefined> {
    const sealId = this.checkId(id);
    const [row] = await this.client.query('SELECT mac, body_blob FROM control_seals WHERE seal_id=?', [sealId]);
    if (!row) return undefined;
    return { body: decodeUtf8(row.body_blob), mac: decodeUtf8(row.mac) };
  }

  async has(id: string): Promise<boolean> {
    const sealId = this.checkId(id);
    const [row] = await this.client.query('SELECT 1 AS found FROM control_seals WHERE seal_id=?', [sealId]);
    return !!row;
  }

  async retire(id: string): Promise<void> {
    if (!RETIRE_ID_PATTERN.test(id)) throw Error('BAD_REFERENCE');
    await this.client.execute('DELETE FROM control_seals WHERE seal_id=?', [key(id, 128)]);
  }

  async list(prefix = ''): Promise<string[]> {
    if (prefix.startsWith(LOCK_PREFIX)) return [];
    const rows = prefix
      ? await this.client.query(
        "SELECT seal_id FROM control_seals WHERE seal_id LIKE ? AND seal_id NOT LIKE 'lock:%' ORDER BY seal_id",
        [key(prefix.replace(/[%_\\]/g, '\\$&') + '%', 129)],
      )
      : await this.client.query("SELECT seal_id FROM control_seals WHERE seal_id NOT LIKE 'lock:%' ORDER BY seal_id");
    return rows.map(row => decodeUtf8(row.seal_id));
  }

  putFence(scope: string, epoch: number, body: string, mac: string): Promise<void> {
    const id = scope + '.fence';
    const sealId = this.checkId(id);
    return this.client.transaction(async tx => {
      const [row] = await tx.query('SELECT body_blob FROM control_seals WHERE seal_id=? FOR UPDATE', [sealId]);
      const previous = row ? Number(JSON.parse(decodeUtf8(row.body_blob))) : 0;
      if (!Number.isSafeInteger(previous) || !Number.isSafeInteger(epoch) || epoch <= previous)
        throw Error('STALE_FENCE');
      if (!row) {
        await tx.execute(`INSERT INTO control_seals (seal_id,mac,body_blob,version,created_at,updated_at)
          VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`, [sealId, key(mac, 64), encodeUtf8(body, 128)]);
      } else {
        await tx.execute(`UPDATE control_seals SET mac=?, body_blob=?, version=version+1, updated_at=UTC_TIMESTAMP(3)
          WHERE seal_id=?`, [key(mac, 64), encodeUtf8(body, 128), sealId]);
      }
    }, { retries: 5 });
  }

  async withLock<T>(lockKey: string, run: (lease?: SealLockLease) => Promise<T>): Promise<T> {
    const lockId = key(LOCK_PREFIX + sha(lockKey).slice(0, 64), 128);
    const token = key(randomBytes(32).toString('hex'), 64);
    const leaseMs = 30_000;
    const deadline = Date.parse(await clock(this.client)) + leaseMs;
    const payload = (ms: number) => encodeUtf8(JSON.stringify({ expiresAtMs: ms + leaseMs }), 256);
    // Start the local budget before sampling database time, so round trips consume the lease.
    const localDeadline = () => performance.now() + Math.max(0, leaseMs - 1000);
    let expiresLocalMs = 0;
    for (;;) {
      const acquired = await this.client.transaction(async tx => {
        const [row] = await tx.query('SELECT mac, body_blob FROM control_seals WHERE seal_id=? FOR UPDATE', [lockId]);
        expiresLocalMs = localDeadline();
        const now = Date.parse(await clock(tx));
        if (!row) {
          try {
            await tx.execute(`INSERT INTO control_seals (seal_id,mac,body_blob,version,created_at,updated_at)
              VALUES (?,?,?,1,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`, [lockId, token, payload(now)]);
            return true;
          } catch (err) {
            if (!isDuplicateKey(err)) throw err;
            return false;
          }
        }
        const { expiresAtMs } = JSON.parse(decodeUtf8(row.body_blob));
        if (typeof expiresAtMs === 'number' && expiresAtMs <= now) {
          const res = await tx.execute(`UPDATE control_seals
            SET mac=?, body_blob=?, version=version+1, updated_at=UTC_TIMESTAMP(3)
            WHERE seal_id=? AND mac=?`, [token, payload(now), lockId, row.mac]);
          return res.affectedRows > 0;
        }
        if (now >= deadline) throw Error('SCOPE_BUSY');
        return false;
      }, { retries: 5 });
      if (acquired) break;
      await delay(25);
    }

    const controller = new AbortController();
    let lost = false;
    const lose = () => {
      if (lost) return;
      lost = true;
      controller.abort(Error('SCOPE_LEASE_LOST'));
    };
    const assertHeld = () => {
      if (lost || controller.signal.aborted || performance.now() >= expiresLocalMs) {
        lose();
        throw controller.signal.reason;
      }
    };
    const watchExpiry = () => setTimeout(lose, Math.max(0, Math.ceil(expiresLocalMs - performance.now()))).unref();
    let expiry = watchExpiry();
    let renewing: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
      if (lost || renewing) return;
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
      return await run({ signal: controller.signal, assertHeld });
    } finally {
      clearInterval(heartbeat);
      await renewing;
      clearTimeout(expiry);
      if (!lost) await this.client.execute('DELETE FROM control_seals WHERE seal_id=? AND mac=?', [lockId, token])
        .catch(() => console.warn('SCOPE_LEASE_RELEASE_FAILED'));
      else console.warn('SCOPE_LEASE_LOST');
    }
  }
}

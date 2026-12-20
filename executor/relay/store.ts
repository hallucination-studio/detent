import { createHash, randomUUID } from 'node:crypto';
import {
  decodeUtf8, encodeJsonBlob, encodeUtf8, fromMysqlUtcDatetime, isDuplicateKey, safeNumber, toMysqlUtcDatetime,
  type MysqlClient, type MysqlExecutor,
} from '../../storage/src/index.ts';

export interface CaseWatch {
  readonly watchId: string;
  readonly kind: 'adapter' | 'timer';
  readonly adapterId?: string;
  readonly binding?: string;
  readonly resourceKey?: string;
  readonly projectId?: string | number;
  readonly input?: Record<string, unknown>;
  readonly expected?: Record<string, unknown>;
  readonly targetId: string;
  readonly targetSha?: string;
  readonly createdAt: string;
  readonly timeoutAt: string;
  readonly metadata?: Record<string, unknown>;
}

interface RepairBudget {
  readonly repairCommits: number;
  readonly maxRepairCommits: number;
  readonly failureFingerprints: Record<string, number>;
  readonly maxRepeatedFingerprint: number;
  readonly startedAt: string;
  readonly maxElapsedMs: number;
}

export interface CaseRecord {
  readonly caseId: string;
  readonly permissionDomain: string;
  readonly originChannel: string;
  readonly originProjectId: string;
  readonly originTopic: string;
  readonly threadScope: string;
  readonly speakerId: string;
  readonly audience: string;
  readonly internal: boolean;
  readonly sessionId: string;
  readonly sessionWriterEpoch: number;
  readonly businessKey?: string;
  readonly status: 'ACTIVE' | 'WATCHING' | 'WAITING_APPROVAL' | 'BLOCKED' | 'DONE';
  readonly watches: readonly CaseWatch[];
  readonly budget: RepairBudget;
  readonly dueAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface WakeupRecord {
  readonly wakeupId: string;
  readonly caseId: string;
  readonly dedupKey: string;
  readonly kind: 'WEBHOOK' | 'WATCH_MATCH' | 'OVERDUE_POLL' | 'APPROVAL';
  readonly state: 'READY' | 'ADMITTED' | 'SETTLED';
  readonly leaseOwner: string | null;
  readonly leaseUntil: string | null;
  readonly generation: number;
  readonly dshMessageId: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ClaimedWakeup = WakeupRecord & { state: 'READY' | 'ADMITTED'; leaseOwner: string; leaseUntil: string };
type CaseInput = Omit<CaseRecord, 'caseId' | 'status' | 'watches' | 'budget' | 'dueAt' | 'createdAt' | 'updatedAt' | 'sessionWriterEpoch'>
  & { caseId?: string; budget?: Partial<RepairBudget>; sessionWriterEpoch?: number };
type WakeupInput = Pick<WakeupRecord, 'caseId' | 'kind' | 'dedupKey' | 'payload'> & { wakeupId?: string };
type RepairResult = { allowed: true; budget: RepairBudget } | { allowed: false; budget: RepairBudget;
  reason: 'MAX_REPAIR_COMMITS' | 'REPEATED_FAILURE_FINGERPRINT' | 'REPAIR_TIMEOUT' };
type Row = Record<string, unknown>;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function key(value: string, bytes = 128) {
  if (!value.trim()) throw Error('INVALID_RELAY_KEY');
  return encodeUtf8(value, bytes);
}
const clock = async (tx: MysqlExecutor, nowIso?: string) => nowIso === undefined
  ? fromMysqlUtcDatetime((await tx.query('SELECT UTC_TIMESTAMP(3) AS ts'))[0].ts)
  : fromMysqlUtcDatetime(toMysqlUtcDatetime(nowIso));

function identity(c: CaseInput) {
  return JSON.stringify([c.permissionDomain, c.originChannel, c.originProjectId, c.originTopic, c.threadScope,
    c.speakerId, c.audience, c.internal]);
}

function readCase(row: Row): CaseRecord {
  return {
    caseId: decodeUtf8(row.case_id), permissionDomain: decodeUtf8(row.permission_domain),
    originChannel: decodeUtf8(row.origin_channel), originProjectId: decodeUtf8(row.origin_project_id),
    originTopic: decodeUtf8(row.origin_topic), threadScope: decodeUtf8(row.thread_scope),
    speakerId: decodeUtf8(row.speaker_id), audience: decodeUtf8(row.audience), internal: !!safeNumber(row.internal_flag),
    sessionId: decodeUtf8(row.session_id),
    sessionWriterEpoch: row.session_writer_epoch === undefined || row.session_writer_epoch === null ? 0 : safeNumber(row.session_writer_epoch),
    status: decodeUtf8(row.status) as CaseRecord['status'],
    ...(row.business_key === null ? {} : { businessKey: decodeUtf8(row.business_key) }),
    watches: JSON.parse(decodeUtf8(row.watches_json)), budget: JSON.parse(decodeUtf8(row.budget_json)),
    dueAt: row.due_at === null ? null : fromMysqlUtcDatetime(row.due_at),
    createdAt: fromMysqlUtcDatetime(row.created_at), updatedAt: fromMysqlUtcDatetime(row.updated_at),
  };
}

function readWakeup(row: Row): WakeupRecord {
  return {
    wakeupId: decodeUtf8(row.wakeup_id), caseId: decodeUtf8(row.case_id), dedupKey: decodeUtf8(row.dedup_key),
    kind: decodeUtf8(row.kind) as WakeupRecord['kind'], state: decodeUtf8(row.state) as WakeupRecord['state'],
    leaseOwner: row.lease_owner === null ? null : decodeUtf8(row.lease_owner),
    leaseUntil: row.lease_until === null ? null : fromMysqlUtcDatetime(row.lease_until),
    generation: safeNumber(row.generation), dshMessageId: decodeUtf8(row.dsh_message_id),
    payload: JSON.parse(decodeUtf8(row.payload_json)),
    createdAt: fromMysqlUtcDatetime(row.created_at), updatedAt: fromMysqlUtcDatetime(row.updated_at),
  };
}

async function lockCase(tx: MysqlExecutor, caseId: string) {
  const [row] = await tx.query('SELECT * FROM cases WHERE case_id=? FOR UPDATE', [key(caseId)]);
  if (!row) throw Error('CASE_NOT_FOUND');
  return readCase(row);
}

async function upsertWatchRow(tx: MysqlExecutor, caseId: string, w: CaseWatch, nowIso: string) {
  const timeout = toMysqlUtcDatetime(w.timeoutAt);
  const created = toMysqlUtcDatetime(w.createdAt);
  const now = toMysqlUtcDatetime(nowIso);
  await tx.execute(`INSERT INTO watches
    (watch_id,case_id,kind,adapter_id,binding,resource_key,project_id,target_id,target_sha,status,next_poll_at,timeout_at,watch_json,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'OPEN',?,?,?,?,?)
    ON DUPLICATE KEY UPDATE
      kind=VALUES(kind), adapter_id=VALUES(adapter_id), binding=VALUES(binding), resource_key=VALUES(resource_key),
      project_id=VALUES(project_id), target_id=VALUES(target_id), target_sha=VALUES(target_sha), status='OPEN',
      next_poll_at=VALUES(next_poll_at), timeout_at=VALUES(timeout_at), watch_json=VALUES(watch_json), updated_at=VALUES(updated_at)`,
  [
    key(w.watchId), key(caseId), w.kind,
    w.adapterId ? key(w.adapterId) : null,
    w.binding ? key(w.binding) : null,
    w.resourceKey ? key(w.resourceKey, 256) : null,
    w.projectId !== undefined ? key(String(w.projectId)) : null,
    key(w.targetId, 256),
    w.targetSha ? key(w.targetSha, 64) : null,
    timeout, timeout, encodeJsonBlob(w, 16384), created, now,
  ]);
}

async function saveWatches(tx: MysqlExecutor, c: CaseRecord, watches: CaseWatch[]) {
  const dueAt = watches.map(w => toMysqlUtcDatetime(w.timeoutAt)).sort()[0] ?? null;
  const status = dueAt ? 'WATCHING' : 'ACTIVE';
  await tx.execute(`UPDATE cases SET watches_json=?, status=?, due_at=?, updated_at=UTC_TIMESTAMP(3)
    WHERE case_id=?`, [encodeJsonBlob(watches, 16384), status, dueAt, key(c.caseId)]);
}

async function enqueue(tx: MysqlExecutor, c: CaseRecord, input: Omit<WakeupInput, 'caseId'>) {
  const wakeupId = input.wakeupId ?? randomUUID();
  const dedup = key(input.dedupKey, 256);
  const dshId = sha(c.sessionId + '\n' + wakeupId);
  let inserted = true;
  try {
    await tx.execute(`INSERT INTO inbox_wakeups
      (wakeup_id,case_id,dedup_key,kind,dsh_message_id,payload_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
    [key(wakeupId), key(c.caseId), dedup, input.kind, key(dshId, 64), encodeJsonBlob(input.payload, 32768)]);
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    inserted = false;
  }
  const [row] = await tx.query('SELECT * FROM inbox_wakeups WHERE dedup_key=?', [dedup]);
  if (!row || decodeUtf8(row.case_id) !== c.caseId) throw Error('WAKEUP_BINDING_MISMATCH');
  return { inserted, wakeup: readWakeup(row) };
}

export class RelayStore {
  constructor(private readonly client: MysqlClient) {}

  #write<T>(work: (tx: MysqlExecutor) => Promise<T>) {
    return this.client.transaction(work, { retries: 5 });
  }

  ensureCase(input: CaseInput): Promise<CaseRecord> {
    const c = structuredClone(input);
    const caseId = c.caseId ?? sha(identity(c));
    return this.#write(async tx => {
      const startedAt = await clock(tx);
      const budget: RepairBudget = { repairCommits: 0, maxRepairCommits: 3, failureFingerprints: {},
        maxRepeatedFingerprint: 2, startedAt, maxElapsedMs: 45 * 60_000, ...c.budget };
      toMysqlUtcDatetime(budget.startedAt);
      for (const n of [budget.repairCommits, budget.maxRepairCommits, budget.maxRepeatedFingerprint, budget.maxElapsedMs,
        ...Object.values(budget.failureFingerprints)]) {
        if (!Number.isSafeInteger(n) || n < 0) throw Error('INVALID_REPAIR_BUDGET');
      }
      await tx.execute(`INSERT INTO cases (case_id,permission_domain,origin_channel,origin_project_id,origin_topic,
        thread_scope,speaker_id,audience,internal_flag,session_id,business_key,status,watches_json,budget_json,
        created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,'ACTIVE',?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))
        ON DUPLICATE KEY UPDATE case_id=case_id`,
      [key(caseId), key(c.permissionDomain, 256), c.originChannel, key(c.originProjectId), key(c.originTopic, 256),
        key(c.threadScope, 256), key(c.speakerId, 256), c.audience, Number(c.internal), key(c.sessionId),
        c.businessKey === undefined ? null : key(c.businessKey, 512), encodeJsonBlob([], 16384), encodeJsonBlob(budget, 4096)]);
      const existing = await lockCase(tx, caseId);
      if (identity(existing) !== identity(c)) throw Error('CASE_BINDING_MISMATCH');
      return existing;
    });
  }

  async getCase(caseId: string) {
    const [row] = await this.client.query('SELECT * FROM cases WHERE case_id=?', [key(caseId)]);
    return row ? readCase(row) : undefined;
  }

  async watchingCases() {
    return (await this.client.query("SELECT * FROM cases WHERE status='WATCHING'")).map(readCase);
  }

  async findCasesByWatch(filter: {
    kind?: CaseWatch['kind']; adapterId?: string; binding?: string; targetId?: string; projectId?: string | number; sha?: string;
  }) {
    const { kind, adapterId, binding, projectId, targetId, sha } = filter;
    const conds = ["w.status='OPEN'", "c.status='WATCHING'"];
    const params: unknown[] = [];
    if (kind !== undefined) { conds.push('w.kind=?'); params.push(kind); }
    if (adapterId !== undefined) { conds.push('w.adapter_id=?'); params.push(key(adapterId)); }
    if (binding !== undefined) { conds.push('w.binding=?'); params.push(key(binding)); }
    if (projectId !== undefined) { conds.push('w.project_id=?'); params.push(key(String(projectId))); }
    if (targetId !== undefined && sha !== undefined) {
      conds.push('(w.target_id=? OR w.target_sha=?)');
      params.push(key(targetId, 256), key(sha, 64));
    } else if (targetId !== undefined) {
      conds.push('w.target_id=?');
      params.push(key(targetId, 256));
    } else if (sha !== undefined) {
      conds.push('w.target_sha=?');
      params.push(key(sha, 64));
    }
    const rows = await this.client.query(
      `SELECT DISTINCT c.* FROM cases c JOIN watches w ON w.case_id=c.case_id WHERE ${conds.join(' AND ')}`,
      params,
    );
    return rows.map(readCase);
  }

  registerWatch(caseId: string, watch: CaseWatch) {
    return this.#write(async tx => {
      const c = await lockCase(tx, caseId);
      const now = await clock(tx);
      const watches = c.watches.filter(w => w.watchId !== watch.watchId);
      await upsertWatchRow(tx, c.caseId, watch, now);
      await saveWatches(tx, c, [...watches, watch]);
    });
  }

  satisfyWatch(caseId: string, watchId: string, input: Omit<WakeupInput, 'caseId'>, alsoMatched: readonly string[] = []) {
    const matched = new Set([watchId, ...alsoMatched]);
    return this.#write(async tx => {
      const c = await lockCase(tx, caseId);
      const now = await clock(tx);
      const result = await enqueue(tx, c, input);
      if (result.inserted) {
        if (!c.watches.some(w => w.watchId === watchId)) throw Error('WATCH_NOT_FOUND');
        for (const id of matched) {
          await tx.execute("UPDATE watches SET status='MATCHED', updated_at=? WHERE watch_id=? AND case_id=?",
            [toMysqlUtcDatetime(now), key(id), key(c.caseId)]);
        }
        const watches = c.watches.filter(w => !matched.has(w.watchId));
        await saveWatches(tx, c, watches);
      }
      return result;
    });
  }

  cancelWatch(caseId: string, watchId: string, nowIso?: string): Promise<boolean> {
    return this.#closeWatch(caseId, watchId, 'CANCELED', nowIso);
  }

  expireWatch(caseId: string, watchId: string, nowIso?: string): Promise<boolean> {
    return this.#closeWatch(caseId, watchId, 'EXPIRED', nowIso);
  }

  #closeWatch(caseId: string, watchId: string, status: 'CANCELED' | 'EXPIRED', nowIso?: string): Promise<boolean> {
    return this.#write(async tx => {
      const c = await lockCase(tx, caseId);
      const now = await clock(tx, nowIso);
      const res = await tx.execute("UPDATE watches SET status=?, updated_at=? WHERE watch_id=? AND case_id=? AND status='OPEN'",
        [status, toMysqlUtcDatetime(now), key(watchId), key(c.caseId)]);
      const watches = c.watches.filter(w => w.watchId !== watchId);
      const changed = res.affectedRows > 0 || watches.length !== c.watches.length;
      if (changed) await saveWatches(tx, c, watches);
      return changed;
    });
  }

  async listOpenWatches(limit = 64): Promise<Array<{ caseId: string; watch: CaseWatch; nextPollAt: string }>> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw Error('INVALID_POLL_LIMIT');
    const rows = await this.client.query(
      `SELECT case_id, watch_json, next_poll_at FROM watches WHERE status='OPEN' ORDER BY next_poll_at ASC LIMIT ${limit}`,
    );
    return rows.map(row => ({
      caseId: decodeUtf8(row.case_id),
      watch: JSON.parse(decodeUtf8(row.watch_json)) as CaseWatch,
      nextPollAt: fromMysqlUtcDatetime(row.next_poll_at),
    }));
  }

  async expireOverdueWatches(graceMs: number, nowIso?: string, limit = 32): Promise<number> {
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw Error('INVALID_WATCH_EXPIRY');
    }
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const cutoff = toMysqlUtcDatetime(new Date(Date.parse(now) - graceMs).toISOString());
      const rows = await tx.query(
        `SELECT watch_id, case_id FROM watches WHERE status='OPEN' AND timeout_at<=?
         ORDER BY timeout_at, watch_id LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
        [cutoff],
      );
      if (!rows.length) return 0;
      const byCase = new Map<string, Set<string>>();
      for (const row of rows) {
        const cid = decodeUtf8(row.case_id);
        const wid = decodeUtf8(row.watch_id);
        await tx.execute("UPDATE watches SET status='EXPIRED', updated_at=? WHERE watch_id=? AND case_id=? AND status='OPEN'",
          [toMysqlUtcDatetime(now), key(wid), key(cid)]);
        const set = byCase.get(cid) ?? new Set<string>();
        set.add(wid);
        byCase.set(cid, set);
      }
      for (const [cid, expiredIds] of byCase) {
        const c = await lockCase(tx, cid);
        const remaining = c.watches.filter(w => !expiredIds.has(w.watchId));
        if (remaining.length !== c.watches.length) await saveWatches(tx, c, remaining);
      }
      return rows.length;
    });
  }

  recordRepairAttempt(caseId: string, failureFingerprint: string, nowIso?: string, claim?: ClaimedWakeup): Promise<RepairResult> {
    return this.#write(async tx => {
      if (claim) {
        const [row] = await tx.query('SELECT * FROM inbox_wakeups WHERE wakeup_id=? FOR UPDATE', [key(claim.wakeupId)]);
        const current = row && readWakeup(row);
        if (!current || current.caseId !== caseId || current.leaseOwner !== claim.leaseOwner || current.generation !== claim.generation ||
            current.state !== 'ADMITTED' || !current.leaseUntil || current.leaseUntil <= await clock(tx, nowIso))
          throw Error('STALE_WAKEUP_LEASE');
        if (current.payload.repairResult) return current.payload.repairResult as RepairResult;
      }
      const save = async (result: RepairResult) => {
        if (claim) await tx.execute('UPDATE inbox_wakeups SET payload_json=? WHERE wakeup_id=?',
          [encodeJsonBlob({ ...claim.payload, repairResult: result }, 32768), key(claim.wakeupId)]);
        return result;
      };
      const { budget } = await lockCase(tx, caseId);
      const now = await clock(tx, nowIso);
      const counts = budget.failureFingerprints;
      const hits = Object.hasOwn(counts, failureFingerprint) ? counts[failureFingerprint] : 0;
      const reason = budget.repairCommits >= budget.maxRepairCommits ? 'MAX_REPAIR_COMMITS'
        : hits >= budget.maxRepeatedFingerprint ? 'REPEATED_FAILURE_FINGERPRINT'
        : Date.parse(now) - Date.parse(budget.startedAt) >= budget.maxElapsedMs ? 'REPAIR_TIMEOUT' : undefined;
      if (reason) {
        await tx.execute("UPDATE cases SET status='BLOCKED',updated_at=? WHERE case_id=?", [toMysqlUtcDatetime(now), key(caseId)]);
        return save({ allowed: false, reason, budget });
      }
      const updated = { ...budget, repairCommits: budget.repairCommits + 1,
        failureFingerprints: { ...counts, [failureFingerprint]: hits + 1 } };
      await tx.execute('UPDATE cases SET budget_json=?,updated_at=? WHERE case_id=?',
        [encodeJsonBlob(updated, 4096), toMysqlUtcDatetime(now), key(caseId)]);
      return save({ allowed: true, budget: updated });
    });
  }

  enqueueWakeup(input: WakeupInput) {
    return this.#write(async tx => enqueue(tx, await lockCase(tx, input.caseId), input));
  }

  async claimNextWakeup(leaseOwner: string, leaseMs: number, nowIso?: string): Promise<ClaimedWakeup | undefined> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw Error('INVALID_WAKEUP_LEASE');
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const [row] = await tx.query(`SELECT * FROM inbox_wakeups WHERE state IN ('READY','ADMITTED')
        AND (lease_until IS NULL OR lease_until<=?) ORDER BY created_at, wakeup_id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [toMysqlUtcDatetime(now)]);
      if (!row) return;
      const w = readWakeup(row);
      if (w.state === 'SETTLED') throw Error('STALE_WAKEUP_LEASE');
      const leaseUntil = new Date(Date.parse(now) + leaseMs).toISOString();
      const generation = safeNumber(w.generation + 1);
      await tx.execute(`UPDATE inbox_wakeups SET lease_owner=?,lease_until=?,generation=?,updated_at=?
        WHERE wakeup_id=?`, [key(leaseOwner), toMysqlUtcDatetime(leaseUntil), generation, toMysqlUtcDatetime(now), key(w.wakeupId)]);
      return { ...w, state: w.state, generation, leaseOwner, leaseUntil, updatedAt: now };
    });
  }

  markWakeupAdmitted(wakeupId: string, leaseOwner: string, generation: number, nowIso?: string) {
    return this.#transition(wakeupId, leaseOwner, generation, 'ADMITTED', nowIso);
  }

  settleWakeup(wakeupId: string, leaseOwner: string, generation: number, nextCaseStatus?: CaseRecord['status'], nowIso?: string) {
    return this.#transition(wakeupId, leaseOwner, generation, 'SETTLED', nowIso, nextCaseStatus);
  }

  #transition(wakeupId: string, leaseOwner: string, generation: number, state: 'ADMITTED' | 'SETTLED',
    nowIso?: string, nextCaseStatus?: CaseRecord['status']) {
    return this.#write(async tx => {
      const [row] = await tx.query('SELECT * FROM inbox_wakeups WHERE wakeup_id=? FOR UPDATE', [key(wakeupId)]);
      const w = row && readWakeup(row);
      const now = await clock(tx, nowIso);
      if (!w || w.state === 'SETTLED' || w.leaseOwner !== leaseOwner || w.generation !== generation ||
        !w.leaseUntil || w.leaseUntil <= now) throw Error('STALE_WAKEUP_LEASE');
      if (state === 'SETTLED' && w.state !== 'ADMITTED') throw Error('INVALID_WAKEUP_TRANSITION');
      if (w.state === state) return;
      await tx.execute('UPDATE inbox_wakeups SET state=?,lease_until=?,updated_at=? WHERE wakeup_id=?',
        [state, state === 'SETTLED' ? null : toMysqlUtcDatetime(w.leaseUntil), toMysqlUtcDatetime(now), key(wakeupId)]);
      if (nextCaseStatus) await tx.execute('UPDATE cases SET status=?,updated_at=? WHERE case_id=?',
        [nextCaseStatus, toMysqlUtcDatetime(now), key(w.caseId)]);
    });
  }

  async enqueueOverdueWatchWakeups(nowIso?: string, limit = 32) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw Error('INVALID_POLL_LIMIT');
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const rows = await tx.query(`SELECT DISTINCT c.* FROM cases c JOIN watches w ON w.case_id=c.case_id
        WHERE c.status='WATCHING' AND w.status='OPEN' AND w.next_poll_at<=?
        ORDER BY w.next_poll_at, c.case_id LIMIT ${limit} FOR UPDATE SKIP LOCKED`, [toMysqlUtcDatetime(now)]);
      const retryAt = toMysqlUtcDatetime(new Date(Date.parse(now) + 60_000).toISOString());
      let count = 0;
      for (const c of rows.map(readCase)) {
        const result = await enqueue(tx, c, { kind: 'OVERDUE_POLL',
          dedupKey: 'overdue:' + c.caseId + ':' + c.dueAt, payload: { dueAt: c.dueAt } });
        if (result.inserted) count++;
        await tx.execute("UPDATE watches SET next_poll_at=?, updated_at=? WHERE case_id=? AND status='OPEN' AND next_poll_at<=?",
          [retryAt, toMysqlUtcDatetime(now), key(c.caseId), toMysqlUtcDatetime(now)]);
        await tx.execute('UPDATE cases SET due_at=?,updated_at=? WHERE case_id=?',
          [retryAt, toMysqlUtcDatetime(now), key(c.caseId)]);
      }
      return count;
    });
  }
}

import { createHash, randomUUID } from 'node:crypto';
import {
  decodeUtf8, encodeJsonBlob, encodeUtf8, fromMysqlUtcDatetime, isDuplicateKey, safeNumber, toMysqlUtcDatetime,
  type MysqlClient, type MysqlExecutor,
} from '../../storage/src/index.ts';

import { classification, MAX_SELF_REPAIR_ATTEMPTS, type Classification, type WatchSpec,
  type WakeupKind, type WakeupPayload } from '../contracts.ts';

export interface CaseWatch extends WatchSpec {
  readonly watchId: string;
  readonly createdAt: string;
  readonly timeoutAt: string;
}

const payloadBytes = 8 * 1024 * 1024;
const watchBytes = 1024 * 1024;

export interface CasePlanState {
  readonly active: boolean;
  readonly pendingPlanId?: string | null;
  readonly approvedPlanId?: string;
}

interface RepairBudget {
  readonly planState?: CasePlanState;
  readonly reviewRound?: number;
  readonly rejectedDigests?: Readonly<Record<string, string>>;
  readonly repairCommits: number;
  readonly maxRepairCommits: number;
  readonly failureFingerprints: Record<string, number>;
  readonly maxRepeatedFingerprint: number;
  readonly startedAt: string;
  readonly maxElapsedMs: number;
  readonly blockHistory?: readonly { at: string; reason: string; repairCommits: number }[];
}

export interface CaseRecord {
  readonly caseId: string;
  readonly permissionDomain: string;
  readonly originChannel: string;
  readonly originProjectId: string;
  readonly originTopic: string;
  readonly threadScope: string;
  readonly speakerId: string;
  readonly audience: Classification;
  readonly internal: boolean;
  readonly sessionId: string;
  readonly sessionWriterEpoch: number;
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
  readonly permissionDomain: string;
  readonly channel: string;
  readonly dedupKey: string;
  readonly kind: WakeupKind;
  readonly state: 'READY' | 'ADMITTED' | 'SETTLED';
  readonly leaseOwner: string | null;
  readonly leaseUntil: string | null;
  readonly generation: number;
  readonly dshMessageId: string;
  readonly payload: WakeupPayload;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WakeupFilter {
  readonly caseId?: string;
  readonly excludeCaseIds?: readonly string[];
  readonly permissionDomain?: string;
  readonly channels?: readonly string[];
}

const DEFAULT_WATCH_POLL_INTERVAL_MS = 30_000;

export type ClaimedWakeup = WakeupRecord & { state: 'READY' | 'ADMITTED'; leaseOwner: string; leaseUntil: string };
type CaseInput = Omit<CaseRecord, 'caseId' | 'status' | 'watches' | 'budget' | 'dueAt' | 'createdAt' | 'updatedAt' | 'sessionWriterEpoch'>
  & { caseId?: string; budget?: Partial<RepairBudget> };
type WakeupInput = Pick<WakeupRecord, 'caseId' | 'kind' | 'dedupKey' | 'payload'> & { wakeupId?: string };
type Row = Record<string, unknown>;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
function key(value: string, bytes = 128) {
  if (!value.trim()) throw Error('INVALID_RELAY_KEY');
  return encodeUtf8(value, bytes);
}
const clock = async (tx: MysqlExecutor, nowIso?: string) => nowIso === undefined
  ? fromMysqlUtcDatetime((await tx.query('SELECT UTC_TIMESTAMP(3) AS ts'))[0].ts)
  : fromMysqlUtcDatetime(toMysqlUtcDatetime(nowIso));

type CaseIdentity = Omit<CaseInput, 'caseId' | 'sessionId' | 'budget' | 'sessionWriterEpoch'>;
function identity(c: CaseIdentity) {
  return JSON.stringify([c.permissionDomain, c.originChannel, c.originProjectId, c.originTopic, c.threadScope,
    c.speakerId, c.audience, c.internal]);
}

function caseScope(filter?: WakeupFilter) {
  const conds: string[] = [];
  const params: unknown[] = [];
  if (filter?.caseId !== undefined) {
    conds.push('c.case_id=?');
    params.push(key(filter.caseId));
  }
  if (filter?.permissionDomain !== undefined) {
    conds.push('c.permission_domain=?');
    params.push(key(filter.permissionDomain, 1024));
  }
  if (filter?.channels) {
    conds.push(filter.channels.length ? `c.origin_channel IN (${filter.channels.map(() => '?').join(',')})` : 'FALSE');
    params.push(...filter.channels);
  }
  return { conds, params, join: conds.length ? 'JOIN cases c ON c.case_id=w.case_id' : '' };
}

function readCase(row: Row): CaseRecord {
  return {
    caseId: decodeUtf8(row.case_id), permissionDomain: decodeUtf8(row.permission_domain),
    originChannel: decodeUtf8(row.origin_channel), originProjectId: decodeUtf8(row.origin_project_id),
    originTopic: decodeUtf8(row.origin_topic), threadScope: decodeUtf8(row.thread_scope),
    speakerId: decodeUtf8(row.speaker_id), audience: classification.parse(decodeUtf8(row.audience)), internal: !!safeNumber(row.internal_flag),
    sessionId: decodeUtf8(row.session_id),
    sessionWriterEpoch: safeNumber(row.session_writer_epoch),
    status: decodeUtf8(row.status) as CaseRecord['status'],
    watches: JSON.parse(decodeUtf8(row.watches_json)), budget: JSON.parse(decodeUtf8(row.budget_json)),
    dueAt: row.due_at === null ? null : fromMysqlUtcDatetime(row.due_at),
    createdAt: fromMysqlUtcDatetime(row.created_at), updatedAt: fromMysqlUtcDatetime(row.updated_at),
  };
}

function readWakeup(row: Row): WakeupRecord {
  return {
    wakeupId: decodeUtf8(row.wakeup_id), caseId: decodeUtf8(row.case_id),
    permissionDomain: decodeUtf8(row.permission_domain),
    channel: decodeUtf8(row.channel),
    dedupKey: decodeUtf8(row.dedup_key),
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

async function saveBudget(tx: MysqlExecutor, caseId: string, budget: RepairBudget, now?: string) {
  const updated = { ...budget };
  while (Buffer.byteLength(JSON.stringify(updated)) > 4096) {
    const entries = Object.entries(updated.rejectedDigests ?? {});
    if (entries.length) updated.rejectedDigests = Object.fromEntries(entries.slice(1));
    else if (updated.blockHistory?.length) updated.blockHistory = updated.blockHistory.slice(1);
    else break;
  }
  await tx.execute('UPDATE cases SET budget_json=?,updated_at=COALESCE(?,UTC_TIMESTAMP(3)) WHERE case_id=?',
    [encodeJsonBlob(updated, 4096), now ? toMysqlUtcDatetime(now) : null, key(caseId)]);
  return updated;
}

function watchSemanticKey(w: CaseWatch): string {
  return JSON.stringify([w.kind, w.serviceId, w.repo, w.projectId, w.targetId, w.targetSha, w.path,
    w.statusPath, w.terminalStatuses, w.expectedValue, w.metadata?.speakerId, w.metadata?.approvedPlanId, w.barrier?.groupId, w.barrier?.mode,
    ...(w.query || w.headers ? [w.query, w.headers] : [])]);
}

interface BarrierResult { watchId: string; summary: string }

export function barrierResult(watch: CaseWatch, summary: unknown): BarrierResult {
  return { watchId: watch.watchId, summary: typeof summary === 'string' ? summary.slice(0, 160) : 'WATCH_MATCHED' };
}

function watchPayload(w: CaseWatch, payload: WakeupPayload) {
  // A single event may satisfy watches registered under different plans or speakers.
  const approvedPlanId = w.metadata?.approvedPlanId;
  return { ...payload, approvedPlanId: typeof approvedPlanId === 'string' ? approvedPlanId : undefined,
    data: { sample: payload.data, watchId: w.watchId,
      speakerId: w.metadata?.speakerId, sourceNoteId: w.metadata?.sourceNoteId } };
}

// Keep one copy of the partial results so a 16-way barrier fits the case JSON budget.
async function attachResults(tx: MysqlExecutor, caseId: string, remaining: CaseWatch[], sibling: CaseWatch,
  results: BarrierResult[]) {
  const updated = { ...sibling, metadata: { ...sibling.metadata, barrierResults: results } };
  remaining[remaining.indexOf(sibling)] = updated;
  await tx.execute("UPDATE watches SET watch_json=? WHERE watch_id=? AND case_id=? AND status='OPEN'",
    [encodeJsonBlob(updated, watchBytes), key(updated.watchId), key(caseId)]);
}

async function consumeGroup(tx: MysqlExecutor, c: CaseRecord, watches: readonly CaseWatch[], hits: CaseWatch[],
  payload: WakeupPayload, now: string, status: 'EXPIRED' | 'MATCHED') {
  const [first] = hits;
  const barrier = first.barrier;
  const group = barrier ? watches.filter(w => w.barrier?.groupId === barrier.groupId) : hits;
  const closed = status === 'MATCHED' && barrier?.mode === 'any' ? group : hits;
  for (const w of closed) {
    await tx.execute("UPDATE watches SET status=?, updated_at=? WHERE watch_id=? AND case_id=? AND status='OPEN'",
      [status, toMysqlUtcDatetime(now), key(w.watchId), key(c.caseId)]);
  }
  const remaining = watches.filter(w => !closed.includes(w));
  const bound = watchPayload(first, payload);
  if (!barrier) return { remaining, payload: bound };
  const results: BarrierResult[] = group.flatMap(w => Array.isArray(w.metadata?.barrierResults)
    ? w.metadata.barrierResults : []);
  results.push(...hits.map(w => barrierResult(w, payload.summary)));
  const sibling = remaining.find(w => w.barrier?.groupId === barrier.groupId);
  if (!sibling) return { remaining, payload: { ...bound, data: { ...bound.data, barrier, barrierResults: results } } };
  await attachResults(tx, c.caseId, remaining, sibling, results);
  return { remaining };
}

function initialNextPollAt(w: CaseWatch, nowIso: string, pollIntervalMs: number) {
  const timeoutMs = Date.parse(w.timeoutAt);
  if (w.kind === 'timer') return toMysqlUtcDatetime(w.timeoutAt);
  const pollMs = Math.min(timeoutMs, Date.parse(nowIso) + pollIntervalMs);
  return toMysqlUtcDatetime(new Date(pollMs).toISOString());
}

async function upsertWatchRow(tx: MysqlExecutor, caseId: string, w: CaseWatch, nowIso: string,
  pollIntervalMs = DEFAULT_WATCH_POLL_INTERVAL_MS) {
  if (!Number.isSafeInteger(pollIntervalMs) || pollIntervalMs <= 0) throw Error('INVALID_POLL_INTERVAL');
  const timeout = toMysqlUtcDatetime(w.timeoutAt);
  const nextPoll = initialNextPollAt(w, nowIso, pollIntervalMs);
  const created = toMysqlUtcDatetime(w.createdAt);
  const now = toMysqlUtcDatetime(nowIso);
  const [prior] = await tx.query('SELECT case_id, status FROM watches WHERE watch_id=? FOR UPDATE', [key(w.watchId)]);
  if (prior && (decodeUtf8(prior.case_id) !== caseId || decodeUtf8(prior.status) !== 'OPEN'))
    throw Error('WATCH_ID_CONFLICT');
  const values = [w.kind, w.serviceId ? key(w.serviceId) : null,
    w.projectId === undefined ? null : key(String(w.projectId), 1024),
    w.repo === undefined ? null : key(String(w.repo), 1024),
    key(w.targetId, 1024), w.targetSha ? key(w.targetSha, 64) : null,
    nextPoll, timeout, encodeJsonBlob(w, watchBytes)];
  if (prior) {
    await tx.execute(`UPDATE watches SET kind=?,service_id=?,project_id=?,repo=?,target_id=?,target_sha=?,
      next_poll_at=?,timeout_at=?,watch_json=?,updated_at=? WHERE watch_id=? AND case_id=?`,
      [...values, now, key(w.watchId), key(caseId)]);
  } else {
    await tx.execute(`INSERT INTO watches
      (watch_id,case_id,kind,service_id,project_id,repo,target_id,target_sha,next_poll_at,timeout_at,watch_json,status,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,'OPEN',?,?)`, [key(w.watchId), key(caseId), ...values, created, now]);
  }
}

async function saveWatches(tx: MysqlExecutor, c: CaseRecord, watches: CaseWatch[]) {
  const dueAt = watches.map(w => toMysqlUtcDatetime(w.timeoutAt)).sort()[0] ?? null;
  const resumed = dueAt ? 'WATCHING' : 'ACTIVE';
  const status = c.status === 'BLOCKED' || c.status === 'WAITING_APPROVAL' ? c.status : resumed;
  await tx.execute(`UPDATE cases SET watches_json=?, status=?, due_at=?, updated_at=UTC_TIMESTAMP(3)
    WHERE case_id=?`, [encodeJsonBlob(watches, watchBytes), status, dueAt, key(c.caseId)]);
}

async function enqueue(tx: MysqlExecutor, c: CaseRecord, input: Omit<WakeupInput, 'caseId'>) {
  const wakeupId = input.wakeupId ?? randomUUID();
  const dedup = key(input.dedupKey, 256);
  const dshId = sha(c.sessionId + '\n' + wakeupId);
  let inserted = true;
  try {
    await tx.execute(`INSERT INTO inbox_wakeups
      (wakeup_id,case_id,permission_domain,channel,dedup_key,kind,dsh_message_id,payload_json,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))`,
    [key(wakeupId), key(c.caseId), key(c.permissionDomain, 1024), c.originChannel,
      dedup, input.kind, key(dshId, 64), encodeJsonBlob(input.payload, payloadBytes)]);
  } catch (error) {
    if (!isDuplicateKey(error)) throw error;
    inserted = false;
  }
  const [row] = await tx.query('SELECT * FROM inbox_wakeups WHERE case_id=? AND dedup_key=?', [key(c.caseId), dedup]);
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
      const budget: RepairBudget = { repairCommits: 0, maxRepairCommits: MAX_SELF_REPAIR_ATTEMPTS, failureFingerprints: {},
        maxRepeatedFingerprint: MAX_SELF_REPAIR_ATTEMPTS, startedAt, maxElapsedMs: 45 * 60_000, ...c.budget };
      toMysqlUtcDatetime(budget.startedAt);
      for (const n of [budget.repairCommits, budget.maxRepairCommits, budget.maxRepeatedFingerprint, budget.maxElapsedMs,
        ...Object.values(budget.failureFingerprints)]) {
        if (!Number.isSafeInteger(n) || n < 0) throw Error('INVALID_REPAIR_BUDGET');
      }
      await tx.execute(`INSERT INTO cases (case_id,permission_domain,origin_channel,origin_project_id,origin_topic,
        thread_scope,speaker_id,audience,internal_flag,session_id,status,watches_json,budget_json,
        created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'ACTIVE',?,?,UTC_TIMESTAMP(3),UTC_TIMESTAMP(3))
        ON DUPLICATE KEY UPDATE case_id=case_id`,
      [key(caseId), key(c.permissionDomain, 1024), c.originChannel, key(c.originProjectId, 1024), key(c.originTopic, 2048),
        key(c.threadScope, 2048), key(c.speakerId, 1024), c.audience, Number(c.internal), key(c.sessionId),
        encodeJsonBlob([], watchBytes), encodeJsonBlob(budget, 4096)]);
      const existing = await lockCase(tx, caseId);
      if (identity(existing) !== identity(c)) throw Error('CASE_BINDING_MISMATCH');
      return existing;
    });
  }

  advanceReviewRound(caseId: string) {
    return this.#write(async tx => {
      const { budget } = await lockCase(tx, caseId);
      const reviewRound = (budget.reviewRound ?? 0) + 1;
      await saveBudget(tx, caseId, { ...budget, reviewRound });
      return reviewRound;
    });
  }

  resetReviewCycle(caseId: string) {
    return this.#write(async tx => {
      const { budget } = await lockCase(tx, caseId);
      await saveBudget(tx, caseId, { ...budget, reviewRound: 0 });
    });
  }

  setPlanState(caseId: string, planState: CasePlanState | undefined) {
    return this.#write(async tx => {
      const { budget } = await lockCase(tx, caseId);
      await saveBudget(tx, caseId, { ...budget, planState });
    });
  }

  recordRejectedDigest(caseId: string, requestDigest: string, reason?: string) {
    return this.#write(async tx => {
      const { budget } = await lockCase(tx, caseId);
      const entries = Object.entries(budget.rejectedDigests ?? {}).filter(([id]) => id !== requestDigest);
      entries.push([requestDigest, (reason ?? '').slice(0, 64)]);
      await saveBudget(tx, caseId, { ...budget, reviewRound: 0, rejectedDigests: Object.fromEntries(entries.slice(-8)) });
    });
  }

  clearRejectedDigests(caseId: string) {
    return this.#write(async tx => {
      const { budget } = await lockCase(tx, caseId);
      if (!budget.rejectedDigests) return;
      const updated = { ...budget };
      delete updated.rejectedDigests;
      await saveBudget(tx, caseId, updated);
    });
  }

  markCaseWaitingApproval(caseId: string) {
    return this.#write(async tx => {
      const c = await lockCase(tx, caseId);
      if (c.status !== 'BLOCKED') await tx.execute(
        "UPDATE cases SET status='WAITING_APPROVAL',updated_at=UTC_TIMESTAMP(3) WHERE case_id=?", [key(caseId)]);
    });
  }

  reopenWaitingCase(caseId: string) {
    return this.#write(async tx => {
      const c = await lockCase(tx, caseId);
      if (c.status === 'WAITING_APPROVAL') await tx.execute(
        'UPDATE cases SET status=?,updated_at=UTC_TIMESTAMP(3) WHERE case_id=?', [c.watches.length ? 'WATCHING' : 'ACTIVE', key(caseId)]);
    });
  }

  async getCase(caseId: string) {
    const [row] = await this.client.query('SELECT * FROM cases WHERE case_id=?', [key(caseId)]);
    return row ? readCase(row) : undefined;
  }

  findCaseByIdentity(input: CaseIdentity): Promise<CaseRecord | undefined> {
    return this.getCase(sha(identity(input)));
  }

  async latestWebhookPayload(c: CaseRecord): Promise<WakeupRecord['payload'] | undefined> {
    const [row] = await this.client.query(`SELECT payload_json FROM inbox_wakeups
      WHERE case_id=? AND permission_domain=? AND channel=? AND kind='WEBHOOK' AND state IN ('ADMITTED','SETTLED')
      ORDER BY created_at DESC, wakeup_id DESC LIMIT 1`, [key(c.caseId), key(c.permissionDomain, 1024), c.originChannel]);
    if (!row) return;
    const payload = JSON.parse(decodeUtf8(row.payload_json));
    if (!payload.deadLettered) return payload;
  }

  async listCases(filter: {
    permissionDomain?: string; originChannel?: string; originProjectId?: string;
    status?: CaseRecord['status']; limit?: number;
  } = {}): Promise<CaseRecord[]> {
    const limit = filter.limit ?? 50;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw Error('INVALID_CASE_LIMIT');
    const conds: string[] = [];
    const params: unknown[] = [];
    if (filter.permissionDomain !== undefined) { conds.push('permission_domain=?'); params.push(key(filter.permissionDomain, 1024)); }
    if (filter.originChannel !== undefined) { conds.push('origin_channel=?'); params.push(filter.originChannel); }
    if (filter.originProjectId !== undefined) { conds.push('origin_project_id=?'); params.push(key(filter.originProjectId, 1024)); }
    if (filter.status !== undefined) { conds.push('status=?'); params.push(filter.status); }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const rows = await this.client.query(`SELECT * FROM cases ${where} ORDER BY updated_at DESC, case_id ASC LIMIT ${limit}`, params);
    return rows.map(readCase);
  }

  async watchingCases(filter?: WakeupFilter, limit = 100) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw Error('INVALID_CASE_LIMIT');
    const { conds, params } = caseScope(filter);
    conds.push("c.status='WATCHING'");
    return (await this.client.query(`SELECT c.* FROM cases c WHERE ${conds.join(' AND ')}
      ORDER BY c.due_at, c.case_id LIMIT ${limit}`, params)).map(readCase);
  }

  async findCasesByWatch(filter: WakeupFilter & {
    kind?: CaseWatch['kind']; serviceId?: string; repo?: string | number;
    targetId?: string; projectId?: string | number; sha?: string;
  }) {
    const { kind, serviceId, projectId, repo, targetId, sha } = filter;
    const { conds, params } = caseScope(filter);
    // Open watches still own matching events while the case is paused. Admission waits for settlement.
    conds.push("w.status='OPEN'", "c.status IN ('WATCHING','WAITING_APPROVAL')");
    if (kind !== undefined) { conds.push('w.kind=?'); params.push(kind); }
    if (serviceId !== undefined) { conds.push('w.service_id=?'); params.push(key(serviceId)); }
    if (repo !== undefined) { conds.push('w.repo=?'); params.push(key(String(repo), 1024)); }
    if (projectId !== undefined) { conds.push('w.project_id=?'); params.push(key(String(projectId), 1024)); }
    if (targetId !== undefined && sha !== undefined) {
      conds.push('(w.target_id=? OR w.target_sha=?)');
      params.push(key(targetId, 1024), key(sha, 64));
    } else if (targetId !== undefined) {
      conds.push('w.target_id=?');
      params.push(key(targetId, 1024));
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

  async registerWatch(caseId: string, watch: CaseWatch, options?: { pollIntervalMs?: number }) {
    return (await this.registerWatches(caseId, [watch], options))[0];
  }

  registerWatches(caseId: string, batch: readonly CaseWatch[], options?: { pollIntervalMs?: number }) {
    return this.#write(async tx => {
      const c = await lockCase(tx, caseId);
      const now = await clock(tx);
      const watches = [...c.watches], ids: string[] = [];
      for (const watch of batch) {
        const barrier = watch.barrier;
        if (barrier && watches.some(w => w.barrier?.groupId === barrier.groupId &&
            (w.barrier.mode !== barrier.mode || w.metadata?.speakerId !== watch.metadata?.speakerId ||
              w.metadata?.approvedPlanId !== watch.metadata?.approvedPlanId)))
          throw Error('BARRIER_BINDING_MISMATCH');
        const semanticKey = watchSemanticKey(watch);
        const existing = watches.find(w => w.watchId === watch.watchId) ??
          watches.find(w => watchSemanticKey(w) === semanticKey);
        if (existing && watchSemanticKey(existing) !== semanticKey) throw Error('WATCH_ID_CONFLICT');
        const effective = existing ? { ...watch, watchId: existing.watchId, createdAt: existing.createdAt,
          metadata: { ...existing.metadata, ...watch.metadata } } : watch;
        await upsertWatchRow(tx, c.caseId, effective, now, options?.pollIntervalMs);
        if (existing) watches[watches.indexOf(existing)] = effective;
        else watches.push(effective);
        ids.push(effective.watchId);
      }
      await saveWatches(tx, c, watches);
      return ids;
    });
  }

  satisfyWatch(caseId: string, watchId: string, input: Omit<WakeupInput, 'caseId'>, alsoMatched: readonly string[] = []):
    Promise<{ inserted: boolean; wakeup?: WakeupRecord }> {
    const matched = new Set([watchId, ...alsoMatched]);
    return this.#write(async tx => {
      const c = await lockCase(tx, caseId);
      const now = await clock(tx);
      const [prior] = await tx.query('SELECT * FROM inbox_wakeups WHERE case_id=? AND dedup_key=?', [key(caseId), key(input.dedupKey, 256)]);
      if (prior) {
        if (decodeUtf8(prior.case_id) !== caseId) throw Error('WAKEUP_BINDING_MISMATCH');
        return { inserted: false, wakeup: readWakeup(prior) };
      }
      const first = c.watches.find(w => w.watchId === watchId);
      if (!first) {
        // A competing poll or another member of an any barrier may have won.
        const [closed] = await tx.query("SELECT watch_id FROM watches WHERE watch_id=? AND case_id=? AND status<>'OPEN'",
          [key(watchId), key(caseId)]);
        if (closed) return { inserted: false };
        throw Error('WATCH_NOT_FOUND');
      }
      const hits = [first, ...c.watches.filter(w => w !== first && matched.has(w.watchId))];
      const groups = Map.groupBy(hits, w => JSON.stringify([w.barrier?.groupId, w.metadata?.speakerId, w.metadata?.approvedPlanId]));
      let watches = [...c.watches];
      let result: { inserted: boolean; wakeup?: WakeupRecord } = { inserted: false };
      for (const group of groups.values()) {
        const { remaining, payload } = await consumeGroup(tx, c, watches, group, input.payload, now,
          input.kind === 'OVERDUE_POLL' ? 'EXPIRED' : 'MATCHED');
        watches = remaining;
        if (!payload) continue;
        const event = group[0] === first ? input : { ...input, wakeupId: undefined,
          dedupKey: sha(JSON.stringify([input.dedupKey, group[0].watchId])) };
        const saved = await enqueue(tx, c, { ...event, payload });
        if (!result.wakeup) result = saved;
      }
      await saveWatches(tx, c, watches);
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
      const removed = c.watches.find(w => w.watchId === watchId);
      if (removed?.barrier && Array.isArray(removed.metadata?.barrierResults)) {
        const sibling = watches.find(w => w.barrier?.groupId === removed.barrier!.groupId);
        if (sibling) await attachResults(tx, caseId, watches, sibling, removed.metadata.barrierResults);
      }
      const changed = res.affectedRows > 0 || watches.length !== c.watches.length;
      if (changed) await saveWatches(tx, c, watches);
      return changed;
    });
  }

  async listOpenWatches(limit = 64, filter?: WakeupFilter): Promise<Array<{ caseId: string; watch: CaseWatch; nextPollAt: string }>> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw Error('INVALID_POLL_LIMIT');
    if (filter?.channels && !filter.channels.length) return [];
    const { conds, params, join } = caseScope(filter);
    conds.push("w.status='OPEN'");
    const rows = await this.client.query(
      `SELECT w.case_id, w.watch_json, w.next_poll_at FROM watches w ${join} WHERE ${conds.join(' AND ')} ORDER BY w.next_poll_at ASC LIMIT ${limit}`,
      params,
    );
    return rows.map(row => ({
      caseId: decodeUtf8(row.case_id),
      watch: JSON.parse(decodeUtf8(row.watch_json)) as CaseWatch,
      nextPollAt: fromMysqlUtcDatetime(row.next_poll_at),
    }));
  }

  async listDueOrOverdueWatches(nowIso?: string, limit = 64, filter?: WakeupFilter & { includeKind?: CaseWatch['kind'] }):
    Promise<Array<{ caseId: string; watch: CaseWatch; nextPollAt: string; timedOut: boolean }>> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw Error('INVALID_POLL_LIMIT');
    if (filter?.channels && !filter.channels.length) return [];
    const now = nowIso ? fromMysqlUtcDatetime(toMysqlUtcDatetime(nowIso))
      : fromMysqlUtcDatetime((await this.client.query('SELECT UTC_TIMESTAMP(3) AS ts'))[0].ts);
    const nowDb = toMysqlUtcDatetime(now);
    const { conds, params, join } = caseScope(filter);
    if (join) conds.push("c.status='WATCHING'");
    conds.push("w.status='OPEN'", filter?.includeKind
      ? '(w.next_poll_at<=? OR w.timeout_at<=? OR w.kind=?)' : '(w.next_poll_at<=? OR w.timeout_at<=?)');
    params.push(nowDb, nowDb);
    if (filter?.includeKind) params.push(filter.includeKind);
    const rows = await this.client.query(
      `SELECT w.case_id, w.watch_json, w.next_poll_at, w.timeout_at FROM watches w ${join}
       WHERE ${conds.join(' AND ')} ORDER BY LEAST(w.next_poll_at, w.timeout_at) ASC, w.watch_id ASC LIMIT ${limit}`,
      params,
    );
    return rows.map(row => ({
      caseId: decodeUtf8(row.case_id),
      watch: JSON.parse(decodeUtf8(row.watch_json)) as CaseWatch,
      nextPollAt: fromMysqlUtcDatetime(row.next_poll_at),
      timedOut: fromMysqlUtcDatetime(row.timeout_at) <= now,
    }));
  }

  async expireOverdueWatches(graceMs: number, nowIso?: string, limit = 32,
    options?: WakeupFilter & { emitWakeup?: boolean }): Promise<number> {
    if (!Number.isSafeInteger(graceMs) || graceMs < 0 || !Number.isSafeInteger(limit) || limit < 1) {
      throw Error('INVALID_WATCH_EXPIRY');
    }
    const emitWakeup = options?.emitWakeup ?? true;
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const cutoff = toMysqlUtcDatetime(new Date(Date.parse(now) - graceMs).toISOString());
      const { conds, params, join } = caseScope(options);
      conds.push("w.status='OPEN'", 'w.timeout_at<=?');
      const rows = await tx.query(
        `SELECT w.watch_id, w.case_id, w.watch_json FROM watches w ${join} WHERE ${conds.join(' AND ')}
         ORDER BY w.timeout_at, w.watch_id LIMIT ${limit} FOR UPDATE SKIP LOCKED`,
        [...params, cutoff],
      );
      if (!rows.length) return 0;
      for (const [cid, expired] of Map.groupBy(rows, row => decodeUtf8(row.case_id))) {
        const c = await lockCase(tx, cid);
        let remaining = [...c.watches];
        for (const row of expired) {
          const watchId = decodeUtf8(row.watch_id);
          const watch = remaining.find(w => w.watchId === watchId);
          if (!watch) continue;
          const result = await consumeGroup(tx, c, remaining, [watch], {
            summary: watch.kind === 'timer'
              ? `WATCH_TIMER_DUE ${watch.targetId} ${watch.timeoutAt}`
              : `WATCH_TIMEOUT ${watch.kind} ${watch.targetId} ${watch.timeoutAt}`,
            source: 'watch', projectId: watch.projectId, eventKind: watch.kind,
            data: { timedOut: true, expiredAt: now, targetId: watch.targetId, timeoutAt: watch.timeoutAt },
          }, now, 'EXPIRED');
          remaining = result.remaining;
          if (emitWakeup && result.payload) await enqueue(tx, c, {
            kind: 'OVERDUE_POLL',
            dedupKey: 'watch-expired:' + sha(c.caseId + '\n' + watchId + '\n' + watch.timeoutAt),
            payload: result.payload,
          });
        }
        if (remaining.length !== c.watches.length) await saveWatches(tx, c, remaining);
      }
      return rows.length;
    });
  }

  reopenBlockedCase(caseId: string, reason: string, nowIso?: string): Promise<CaseRecord | undefined> {
    return this.#write(async tx => {
      const id = key(caseId);
      const [row] = await tx.query('SELECT * FROM cases WHERE case_id=? FOR UPDATE', [id]);
      if (!row) return;
      const current = readCase(row);
      if (current.status !== 'BLOCKED') return current;
      const now = await clock(tx, nowIso);
      const { budget } = current;
      const blockHistory = [...(budget.blockHistory ?? []).slice(-4),
        { at: now, reason: reason.slice(0, 128), repairCommits: budget.repairCommits }];
      const updated = { ...budget, repairCommits: 0, failureFingerprints: {}, startedAt: now, blockHistory };
      const saved = await saveBudget(tx, caseId, updated, now);
      await tx.execute("UPDATE cases SET status='ACTIVE' WHERE case_id=?", [id]);
      return { ...current, status: 'ACTIVE' as const, budget: saved, updatedAt: now };
    });
  }

  // Charge and insert under the same case lock. Retries and concurrent replicas share one charge.
  enqueueRepairWakeup(input: WakeupInput, fingerprint: string) {
    return this.#write(async tx => {
      const c = await lockCase(tx, input.caseId);
      const { budget } = c;
      const now = await clock(tx);
      const [prior] = await tx.query('SELECT wakeup_id FROM inbox_wakeups WHERE case_id=? AND dedup_key=?',
        [key(c.caseId), key(input.dedupKey, 256)]);
      if (prior) return { inserted: false, blocked: false };
      const counts = budget.failureFingerprints;
      const hits = Object.hasOwn(counts, fingerprint) ? counts[fingerprint] : 0;
      if (c.status === 'BLOCKED' || budget.repairCommits >= Math.min(MAX_SELF_REPAIR_ATTEMPTS, budget.maxRepairCommits) ||
          hits >= budget.maxRepeatedFingerprint || Date.parse(now) - Date.parse(budget.startedAt) >= budget.maxElapsedMs) {
        const newlyBlocked = c.status !== 'BLOCKED';
        const blockReason: 'already_blocked' | 'attempts_exhausted' | 'repeated_failure' | 'elapsed_timeout' =
          !newlyBlocked ? 'already_blocked'
            : budget.repairCommits >= Math.min(MAX_SELF_REPAIR_ATTEMPTS, budget.maxRepairCommits) ? 'attempts_exhausted'
              : hits >= budget.maxRepeatedFingerprint ? 'repeated_failure' : 'elapsed_timeout';
        if (newlyBlocked) await tx.execute("UPDATE cases SET status='BLOCKED',updated_at=? WHERE case_id=?",
          [toMysqlUtcDatetime(now), key(c.caseId)]);
        return { inserted: false, blocked: true, newlyBlocked, blockReason, repairCommits: budget.repairCommits };
      }
      const updated = { ...budget, repairCommits: budget.repairCommits + 1,
        failureFingerprints: { ...counts, [fingerprint]: hits + 1 } };
      await saveBudget(tx, c.caseId, updated, now);
      const { inserted } = await enqueue(tx, c, { ...input, kind: 'PIPELINE_FAILED' });
      return { inserted, blocked: false };
    });
  }

  enqueueWakeup(input: WakeupInput) {
    return this.#write(async tx => enqueue(tx, await lockCase(tx, input.caseId), input));
  }

  async claimNextWakeup(leaseOwner: string, leaseMs: number, nowIso?: string,
    filter?: WakeupFilter & { schedules?: readonly { projectId: string; id: string }[] }): Promise<ClaimedWakeup | undefined> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw Error('INVALID_WAKEUP_LEASE');
    if (filter?.channels && !filter.channels.length) return undefined;
    return this.#write(async tx => {
      const now = await clock(tx, nowIso);
      const conds = ["state IN ('READY','ADMITTED')", '(lease_until IS NULL OR lease_until<=?)'];
      const params: unknown[] = [toMysqlUtcDatetime(now)];
      if (filter?.caseId) {
        conds.push('case_id=?');
        params.push(key(filter.caseId));
      }
      if (filter?.excludeCaseIds?.length) {
        conds.push(`case_id NOT IN (${filter.excludeCaseIds.map(() => '?').join(',')})`);
        params.push(...filter.excludeCaseIds.map(id => key(id)));
      }
      if (filter?.permissionDomain !== undefined) {
        conds.push('permission_domain=?');
        params.push(key(filter.permissionDomain, 1024));
      }
      if (filter?.channels?.length) {
        conds.push(`channel IN (${filter.channels.map(() => '?').join(',')})`);
        params.push(...filter.channels);
      }
      if (filter?.schedules) {
        const slots = filter.schedules.map(() => '(?,?)').join(',');
        conds.push(slots ? `(channel<>'schedule' OR EXISTS (SELECT 1 FROM cases c WHERE c.case_id=inbox_wakeups.case_id
          AND (c.origin_project_id,c.thread_scope) IN (${slots})))` : "channel<>'schedule'");
        for (const { projectId, id } of filter.schedules) params.push(key(projectId, 1024), key(id, 2048));
      }
      conds.push(`(kind='APPROVAL_SETTLED' OR NOT EXISTS (SELECT 1 FROM cases cs
        WHERE cs.case_id=inbox_wakeups.case_id AND cs.status='WAITING_APPROVAL'))`);
      const [row] = await tx.query(`SELECT * FROM inbox_wakeups WHERE ${conds.join(' AND ')}
        ORDER BY CASE WHEN kind='APPROVAL_SETTLED' THEN 0 WHEN channel='schedule' THEN 2 ELSE 1 END,
          created_at, wakeup_id LIMIT 1 FOR UPDATE SKIP LOCKED`, params);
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

  async releaseWakeupLease(wakeupId: string, leaseOwner: string, generation: number, backoffMs = 3000, nowIso?: string,
    options?: { maxAttempts?: number; errorCode?: string }): Promise<'RELEASED' | 'DEAD_LETTER'> {
    if (!Number.isSafeInteger(backoffMs) || backoffMs < 0 || backoffMs > 300_000) throw Error('INVALID_WAKEUP_BACKOFF');
    const maxAttempts = options?.maxAttempts ?? 8;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1) throw Error('INVALID_WAKEUP_MAX_ATTEMPTS');
    const errorCode = options?.errorCode?.slice(0, 128);
    return this.#write<'RELEASED' | 'DEAD_LETTER'>(async tx => {
      const [row] = await tx.query('SELECT * FROM inbox_wakeups WHERE wakeup_id=? FOR UPDATE', [key(wakeupId)]);
      const w = row && readWakeup(row);
      // A stale release is an idempotent no-op and must not consume the new owner's budget.
      if (!w || w.state === 'SETTLED' || w.leaseOwner !== leaseOwner || w.generation !== generation) return 'RELEASED';
      const now = await clock(tx, nowIso);
      const previous = (w.payload as WakeupPayload & { releaseAttempts?: number }).releaseAttempts;
      const releaseAttempts = (typeof previous === 'number' && Number.isSafeInteger(previous) && previous >= 0 ? previous : 0) + 1;
      if (releaseAttempts >= maxAttempts) {
        const payload = { ...w.payload, releaseAttempts, deadLettered: true,
          lastError: errorCode ?? 'MAX_RELEASE_ATTEMPTS', deadLetteredAt: now };
        await tx.execute(`UPDATE inbox_wakeups SET state='SETTLED', lease_owner=NULL, lease_until=NULL,
          payload_json=?, updated_at=? WHERE wakeup_id=?`,
        [encodeJsonBlob(payload, payloadBytes), toMysqlUtcDatetime(now), key(wakeupId)]);
        return 'DEAD_LETTER';
      }
      const leaseUntil = new Date(Date.parse(now) + backoffMs).toISOString();
      const payload = { ...w.payload, releaseAttempts, ...(errorCode ? { lastError: errorCode } : {}) };
      await tx.execute('UPDATE inbox_wakeups SET lease_owner=NULL, lease_until=?, payload_json=?, updated_at=? WHERE wakeup_id=?',
        [toMysqlUtcDatetime(leaseUntil), encodeJsonBlob(payload, payloadBytes), toMysqlUtcDatetime(now), key(wakeupId)]);
      return 'RELEASED';
    });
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

  async deferWatch(caseId: string, watchId: string) {
    await this.client.execute(`UPDATE watches SET next_poll_at=LEAST(timeout_at, UTC_TIMESTAMP(3) + INTERVAL 30 SECOND),
      updated_at=UTC_TIMESTAMP(3) WHERE case_id=? AND watch_id=? AND status='OPEN'`, [key(caseId), key(watchId)]);
  }
}

import { randomUUID } from 'node:crypto';
import type { PreparedChange, Result } from '../executor/change.ts';
import { visible } from '../executor/connectors/types.ts';
import { safeVerifiedOutput } from '../executor/proposals.ts';
import type {
  ClaimedWebhook, DeliveryOutbox, MysqlWebhookInbox, OutboxRecord, ReconcileQueue,
} from '../executor/relay/control-plane.ts';
import type { CaseRecord, CaseWatch, ClaimedWakeup, RelayStore } from '../executor/relay/store.ts';
import { digest } from '../executor/seal.ts';
import type { ExecutorService } from '../executor/service.ts';
import { caseIdentity, type Partition } from './colleague.ts';
import { TurnPriorityGate, type PriorityTier } from './events.ts';
import type { DeliveryStore } from '../executor/relay/delivery-store.ts';
import { reconcile } from './executor.ts';
import {
  dispatchGenericWebhook, type GenericWebhookEnvelope, type ResolvedWebhookSource, type WebhookSourceConfig,
} from './webhooks/generic.ts';

export type SettledCardResult = Result | { execution: 'rejected'; delivery: 'blocked' };

function continuationBody(c: PreparedChange, result: SettledCardResult): string {
  const body = settlementSummary(c, result);
  if (result.execution === 'rejected' || c.level && !visible(c.level, c.owner.audience)) return body;
  const output = safeVerifiedOutput(result, 2048);
  if (output === undefined) return body;
  const summary = result.outputDigest ? '\n回执输出摘要 ' + result.outputDigest : '';
  return body + summary + '\n已核实回执输出（可信事实）：\n' + JSON.stringify(output);
}

function settlementSummary(c: PreparedChange, result: SettledCardResult): string {
  const applied = result.execution !== 'rejected' ? (result.receipt?.appliedCount ?? c.units) : 0;
  if (result.execution === 'confirmed' && result.delivery === 'done') {
    return '变更 ' + c.id + '（' + c.operation + '）已审批并确认执行完成（已生效 ' +
      applied + '/' + c.units + '）。若当前任务还有后续步骤请继续推进，若已全部闭环请做最终复查总结。';
  }
  if (result.execution === 'confirmed') {
    return '变更 ' + c.id + '（' + c.operation + '）已确认执行（已生效 ' +
      applied + '/' + c.units + '），但交付/健康核验尚未完成（状态：' + result.delivery +
      '）。请独立核验目标业务健康状态并汇报缺口或后续建议，勿重复发送已确认变更。';
  }
  if (result.execution === 'rejected') {
    return '变更 ' + c.id + '（' + c.operation + '）已被人工拒绝（未授权发送，未执行）。请根据拒绝原因调整方案或向负责人确认下一步。';
  }
  if (result.execution === 'failed') {
    return '变更 ' + c.id + '（' + c.operation + '）执行失败，请查明根因并决定后续方案，禁止盲目重发。';
  }
  if (result.execution === 'stale') {
    return '变更 ' + c.id + '（' + c.operation + '）在执行前已过期或基线漂移（未执行）。请重新核对基线并决定是否重新准备提案。';
  }
  return '变更 ' + c.id + '（' + c.operation + '）执行结果尚未完全确认（状态：' + result.execution +
    '）。请先查证目标实际状态，禁止盲目重发。';
}

/**
 * Pure physical storm rate limiter for unattended event wakeups.
 * Enforces only a bounded event rate per topic/source window — zero business workflow rules.
 */
export class UnattendedWakeLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly defaultMaxPerWindow = 10,
    private readonly defaultWindowMs = 60_000,
    private readonly maxTrackedKeys = 4096,
  ) {}

  allow(
    key: string,
    opts: { maxPerWindow?: number; windowMs?: number; nowMs?: number } = {},
  ): boolean {
    const now = opts.nowMs ?? Date.now();
    const windowMs = opts.windowMs ?? this.defaultWindowMs;
    const max = opts.maxPerWindow ?? this.defaultMaxPerWindow;
    const cutoff = now - windowMs;
    const existing = (this.hits.get(key) ?? []).filter(ts => ts > cutoff);
    if (existing.length >= max) {
      this.hits.set(key, existing);
      return false;
    }
    existing.push(now);
    this.hits.set(key, existing);
    if (this.hits.size > this.maxTrackedKeys) {
      const oldest = this.hits.keys().next().value;
      if (oldest !== undefined) this.hits.delete(oldest);
    }
    return true;
  }
}

export function isCaseUnattendedBudgetAllowed(record: CaseRecord | undefined, nowMs = Date.now(),
  opts: { enforceElapsed?: boolean } = {}): boolean {
  if (!record) return true;
  if (record.status === 'BLOCKED') return false;
  const { repairCommits, maxRepairCommits, startedAt, maxElapsedMs } = record.budget;
  if (repairCommits >= maxRepairCommits) return false;
  if (opts.enforceElapsed || repairCommits > 0) {
    const startedMs = Date.parse(startedAt);
    if (Number.isFinite(startedMs) && maxElapsedMs > 0 && nowMs - startedMs > maxElapsedMs) return false;
  }
  return true;
}

async function recordExecution(store: DeliveryStore, caseId: string, c: PreparedChange, result: SettledCardResult) {
  const { execution } = result;
  if (execution === 'waiting') return;
  const status = execution === 'confirmed' ? 'pass' : execution === 'failed' || execution === 'rejected' ? 'fail' : 'unknown';
  await store.recordEvidence(caseId, {
    permissionDomain: c.owner.permissionDomain, layer: 'execution', status,
    eventId: digest([caseId, c.id, execution]), source: 'executor', evidenceRef: c.id, summary: execution,
  }).catch(() => console.warn('DELIVERY_EVIDENCE_FAILED'));
}

export interface DelegatedApprovalOutcome {
  readonly attempted: boolean;
  readonly confirmed: boolean;
  readonly result?: Result;
  readonly note?: string;
}

/**
 * Shared vendor-neutral delegated auto-approval gate.
 * Permits unattended approval strictly when:
 *   (a) adapter plan explicitly returned `delegateReady: true`,
 *   (b) policy allows `delegation: allow` (`delegatedAutoApprove` + `authorizeByPolicy`), and
 *   (c) the Case's physical unattended turn/auto-approve budget is not exceeded.
 */
export async function tryDelegatedAutoApprove(params: {
  executor: ExecutorService;
  changeId: string;
  room: Partition;
  caseRecord?: CaseRecord;
  deliveryStore?: DeliveryStore;
  reconcileQueue?: ReconcileQueue;
  autoReconcileDelaysMs?: readonly number[];
  beforeCommit?: () => Promise<void>;
}): Promise<DelegatedApprovalOutcome> {
  const { executor, changeId, room, caseRecord, reconcileQueue, autoReconcileDelaysMs, beforeCommit } = params;
  const c = await executor.change(changeId);
  const avail = await executor.available(room);
  const regPolicy = avail.find(r => r.policy.operation === c.operation)?.policy;
  if (c.delegateReady !== true) return { attempted: false, confirmed: false };
  if (!isCaseUnattendedBudgetAllowed(caseRecord)) return { attempted: false, confirmed: false };

  if (!regPolicy?.delegatedAutoApprove || await executor.voted(changeId)) return { attempted: false, confirmed: false };

  await beforeCommit?.();
  const grantId = await Promise.resolve(executor.authorizeByPolicy(changeId, regPolicy?.operation ?? c.operation))
    .catch(() => undefined);
  if (!grantId) return { attempted: false, confirmed: false };

  const result = await executor.commit(changeId, grantId);
  if (params.deliveryStore && caseRecord) await recordExecution(params.deliveryStore, caseRecord.caseId, c, result);
  const confirmed = result.execution === 'confirmed';
  if (!confirmed && (result.execution === 'unknown' || result.execution === 'partial') && reconcileQueue) {
    const firstDelay = autoReconcileDelaysMs?.[0] ?? 2000;
    const expiresMs = Date.parse(c.expiresAt);
    if (expiresMs > Date.now()) {
      await reconcileQueue.enqueue({
        effectId: c.effectId,
        changeId: c.id,
        permissionDomain: c.owner.permissionDomain,
        channel: c.owner.channel,
        mode: 'lookup',
        expiresAt: c.expiresAt,
        nextAttemptAt: new Date(Math.min(expiresMs, Date.now() + firstDelay)).toISOString(),
      });
    }
  }
  const note = confirmed
    ? '执行端已确认策略授权的变更，业务结果仍需复查。'
    : '策略授权的变更尚未确认完成，请先查证执行结果。';
  return { attempted: true, confirmed, result, note };
}

export async function settleUnattendedChanges(params: Omit<Parameters<typeof tryDelegatedAutoApprove>[0], 'changeId'> & {
  changes: Iterable<string>;
  onPending: (changeId: string) => Promise<'waiting_approval' | 'blocked' | 'restricted' | undefined>;
}) {
  const { changes, onPending, ...gate } = params;
  const notes: string[] = [], pendingIds: string[] = [];
  let allConfirmed = true, hasRestricted = false;
  for (const changeId of new Set(changes)) {
    const outcome = await tryDelegatedAutoApprove({ ...gate, changeId });
    if (outcome.attempted) {
      if (outcome.note) notes.push(outcome.note);
      allConfirmed &&= outcome.confirmed;
      continue;
    }
    const status = await onPending(changeId);
    if (status === 'restricted') hasRestricted = true;
    pendingIds.push(changeId);
  }
  return { notes, pendingIds, allConfirmed, hasRestricted };
}

export interface ChannelEngineOptions {
  readonly sharedThreadSessions?: boolean;
  readonly priorityGate?: TurnPriorityGate;
  readonly maxConcurrentTurns?: number;
  readonly maxConcurrentInbox?: number;
  readonly continuationChannels?: readonly string[];
  /** Mixed inboxes can dispatch lifecycle events immediately and gate just the resulting turns. */
  readonly inboxPriority?: PriorityTier | 'manual';
  readonly channel: string;
  readonly permissionDomain: string;
  readonly relay?: RelayStore;
  readonly deliveryStore?: DeliveryStore;
  readonly inbox?: MysqlWebhookInbox;
  readonly outbox?: DeliveryOutbox;
  readonly reconcileQueue?: ReconcileQueue;
  readonly executor?: ExecutorService;
  readonly webhookSources?: ReadonlyMap<string, ResolvedWebhookSource>;
  readonly permanentInboxErrors?: ReadonlySet<string>;
  readonly autoReconcileDelaysMs?: readonly number[];
  readonly autoContinueOnSettle?: boolean;
  readonly pollIntervalMs?: number;
  readonly drainIntervalMs?: number;
  readonly reconcilePollMs?: number;
  readonly wakeLeaseMs?: number;
  readonly wakeupChannels?: readonly string[];
  readonly limiter?: UnattendedWakeLimiter;
  readonly checkLiveWatch?: (watch: CaseWatch) => Promise<{ terminal: boolean; summary: string; data?: unknown }>;
  readonly canPollWatch?: (caseRecord: CaseRecord, watch: CaseWatch) => boolean;
  readonly formatWatchMatch?: (
    caseRecord: CaseRecord,
    watch: CaseWatch,
    live: { terminal: boolean; summary: string; data?: unknown } | undefined,
    due: boolean,
  ) => Promise<{ summary: string; payload?: Record<string, unknown> }>;
  readonly verifyOrigin?: (owner: Partition, meta?: { sourceNoteId?: number }) => Promise<boolean>;
  readonly resolveContinuationMeta?: (change: PreparedChange, meta?: { sourceNoteId?: number }) => Promise<{ sourceNoteId?: number }>;
  readonly respondContinuation?: (
    owner: Partition,
    body: string,
    key: string,
    verify: () => Promise<boolean>,
    sourceNoteId?: number,
  ) => Promise<void>;
  readonly deliverOutboxItem: (item: OutboxRecord) => Promise<string | undefined>;
  readonly handleInboxItem: (payload: unknown) => Promise<void>;
  readonly handleWakeup: (
    caseRecord: CaseRecord,
    wakeup: ClaimedWakeup,
    admit: () => Promise<void>,
  ) => Promise<void>;
  readonly onGenericWebhook?: (spec: WebhookSourceConfig, envelope: GenericWebhookEnvelope, matched: number) => Promise<void> | void;
  readonly onCardSettled?: (change: PreparedChange, result: SettledCardResult, meta?: { sourceNoteId?: number }) => Promise<void> | void;
  readonly onReconcileSettled?: (change: PreparedChange, result: Result) => Promise<void>;
  readonly onReconcileUpdate?: (change: PreparedChange, result: Result, asyncRunning: boolean) => Promise<void>;
  readonly onReconcileCleanup?: (changeId: string) => void;
}

const DEFAULT_RECONCILE_DELAYS = [2000, 3000, 5000, 8000, 15000, 30000, 60000, 120000, 300000];
const DEFAULT_PERMANENT_WAKE_ERRORS = new Set(['OUT_OF_SCOPE', 'WRONG_CHANNEL', 'ACCESS_DENIED']);
const pendingReconcile = (r: Result) => r.execution === 'unknown' || r.execution === 'partial';

/**
 * Ultra-thin, vendor-neutral shared control-plane loop for all channels.
 * Coordinates inbox drain, outbox drain, wakeup drain, watch poll (due timers & live checks BEFORE expiry),
 * reconcile worker, and settled-card continuation.
 */
export function createChannelEngine(options: ChannelEngineOptions) {
  const { channel, permissionDomain, relay, inbox, outbox, reconcileQueue, executor } = options;
  const scope = { permissionDomain, channels: options.wakeupChannels ?? [channel] };
  const continuationChannels = options.continuationChannels ?? [channel];
  const delays = options.autoReconcileDelaysMs ?? DEFAULT_RECONCILE_DELAYS;
  const wakeLeaseMs = options.wakeLeaseMs ?? 16 * 60_000;
  const limiter = options.limiter ?? new UnattendedWakeLimiter();
  const gate = options.priorityGate ?? new TurnPriorityGate(options.maxConcurrentTurns);
  function runWithPriority<T>(tier: PriorityTier, fn: () => T | Promise<T>, signal?: AbortSignal) {
    return gate.run(tier, fn, signal);
  }
  const outboxWorker = `${channel}-outbox-${randomUUID()}`;
  const continuationWorker = `${channel}-continuation-${randomUUID()}`;
  const wakeupWorker = `${channel}-wake-${randomUUID()}`;
  const reconcileWorker = `${channel}-reconcile-${randomUUID()}`;
  const inboxWorker = `${channel}-inbox-${randomUUID()}`;
  let stopped = false;

  async function drainOutbox(): Promise<number> {
    if (!outbox) return 0;
    let processed = 0;
    for (;;) {
      if (stopped) break;
      // Exclude multi-minute LLM continuations so slow turns never head-of-line block HTTP note deliveries.
      const item = await outbox.claimNext(outboxWorker, 30_000, undefined, {
        permissionDomain,
        channels: [channel],
        excludeKinds: ['continuation'],
      });
      if (!item) break;
      processed++;
      try {
        if (item.channel && item.channel !== channel) {
          await outbox.markRetry(item.outboxId, outboxWorker, 'WRONG_CHANNEL');
          continue;
        }
        const externalRef = await options.deliverOutboxItem(item);
        await outbox.markSent(item.outboxId, outboxWorker, externalRef);
      } catch (err) {
        const code = err instanceof Error ? err.message : 'OUTBOX_ERROR';
        console.warn('OUTBOX_DELIVERY_RETRY', item.outboxId, item.kind, code);
        await outbox.markRetry(item.outboxId, outboxWorker, code).catch(markErr =>
          console.warn('OUTBOX_MARK_RETRY_FAILED', item.outboxId, markErr instanceof Error ? markErr.message : 'UNKNOWN'));
      }
    }
    return processed;
  }

  async function drainContinuations(): Promise<number> {
    if (!outbox) return 0;
    let processed = 0;
    for (;;) {
      if (stopped) break;
      // Continuations execute full model turns, so hold wakeLeaseMs instead of the 30s HTTP outbox lease.
      const item = await outbox.claimNext(continuationWorker, wakeLeaseMs, undefined, {
        permissionDomain,
        channels: continuationChannels,
        onlyKinds: ['continuation'],
      });
      if (!item) break;
      processed++;
      try {
        const owner = item.payload.owner as Partition;
        if (item.channel && !continuationChannels.includes(item.channel) ||
            owner.channel && (!continuationChannels.includes(owner.channel) || item.channel && owner.channel !== item.channel) ||
            owner.permissionDomain && owner.permissionDomain !== permissionDomain) {
          await outbox.markRetry(item.outboxId, continuationWorker, 'WRONG_CHANNEL');
          continue;
        }
        const p = item.payload;
        const body = String(p.body ?? '');
        const key = String(p.key ?? item.dedupKey);
        const sourceNoteId = typeof p.sourceNoteId === 'number' ? p.sourceNoteId : undefined;
        const verify = () => options.verifyOrigin ? options.verifyOrigin(owner, { sourceNoteId }) : Promise.resolve(true);
        if (!await verify()) {
          await outbox.markSent(item.outboxId, continuationWorker, 'skipped-access');
          continue;
        }
        if (!options.respondContinuation) {
          await outbox.markRetry(item.outboxId, continuationWorker, 'MISSING_CONTINUATION_HANDLER');
          continue;
        }
        await runWithPriority('P0', () => options.respondContinuation!(owner, body, key, verify, sourceNoteId));
        await outbox.markSent(item.outboxId, continuationWorker, key);
      } catch (err) {
        const code = err instanceof Error ? err.message : 'CONTINUATION_ERROR';
        console.warn('OUTBOX_CONTINUATION_RETRY', item.outboxId, code);
        await outbox.markRetry(item.outboxId, continuationWorker, code).catch(markErr =>
          console.warn('OUTBOX_MARK_RETRY_FAILED', item.outboxId, markErr instanceof Error ? markErr.message : 'UNKNOWN'));
      }
    }
    return processed;
  }

  async function drainWakeups(): Promise<number> {
    if (!relay) return 0;
    const seen = new Set<string>();
    let processed = 0;
    for (;;) {
      if (stopped) break;
      const wake = await relay.claimNextWakeup(
        wakeupWorker,
        wakeLeaseMs,
        undefined,
        scope,
      );
      if (!wake || seen.has(wake.wakeupId)) break;
      seen.add(wake.wakeupId);
      processed++;
      const { wakeupId, generation } = wake;
      let admitted = false;
      const admit = async () => {
        if (admitted) return;
        await relay.markWakeupAdmitted(wakeupId, wakeupWorker, generation);
        admitted = true;
      };
      try {
        const c = await relay.getCase(wake.caseId);
        if (!c || c.permissionDomain !== permissionDomain) throw Error('OUT_OF_SCOPE');
        if (!scope.channels.includes(c.originChannel)) {
          throw Error('WRONG_CHANNEL');
        }
        let owner = c;
        if (c.speakerId === 'shared-thread') {
          const speakerId = wake.payload.speakerId;
          if ((wake.kind !== 'WATCH_MATCH' && wake.kind !== 'OVERDUE_POLL') ||
              typeof speakerId !== 'string' || !speakerId || speakerId === 'shared-thread') throw Error('ACCESS_DENIED');
          owner = { ...c, speakerId };
        }
        const results = wake.payload?.barrierResults;
        const event = Array.isArray(results) ? { ...wake, payload: { ...wake.payload,
          summary: String(wake.payload.summary ?? '') + '\n等待项结果（仅作观测样本）\n' + JSON.stringify(results),
        } } : wake;
        await runWithPriority(c.originChannel === 'schedule' ? 'P2' : 'P1', () => options.handleWakeup(owner, event, admit));
        // Always ensure admitted before settling (e.g. policy / notification wakeups).
        await admit();
        await relay.settleWakeup(wakeupId, wakeupWorker, generation);
      } catch (err) {
        const code = err instanceof Error ? err.message : 'WAKEUP_FAILED';
        console.warn('WAKEUP_ADMIT_FAILED', wakeupId, code);
        if (DEFAULT_PERMANENT_WAKE_ERRORS.has(code)) {
          try {
            await admit();
            await relay.settleWakeup(wakeupId, wakeupWorker, generation);
          } catch (settleErr) {
            console.warn('WAKEUP_SETTLE_FAILED', wakeupId, settleErr instanceof Error ? settleErr.message : 'UNKNOWN');
          }
        } else if (typeof relay.releaseWakeupLease === 'function') {
          const backoffMs = code === 'SESSION_WRITER_BUSY' || code === 'LAB_LIMIT' ||
            code.includes('already owned by an active write handle') ? 3000 : 10_000;
          const result = await relay.releaseWakeupLease(wakeupId, wakeupWorker, generation, backoffMs, undefined, { errorCode: code })
            .catch(relErr => console.warn('WAKEUP_RELEASE_FAILED', wakeupId, relErr instanceof Error ? relErr.message : 'UNKNOWN'));
          if (result === 'DEAD_LETTER') console.warn('WAKEUP_DEAD_LETTER', wakeupId, code);
        }
      }
    }
    return processed;
  }

  async function pollWatches(): Promise<number> {
    if (!relay) return 0;
    let matched = 0;
    // CRITICAL ORDER: Evaluate due timer watches and live/overdue adapter watches BEFORE expireOverdueWatches archives them.
    const cases: CaseRecord[] = [];
    const timedOut = new Set<CaseWatch>();
    if (typeof relay.listDueOrOverdueWatches === 'function') {
      const groups = new Map<string, CaseWatch[]>();
      for (const row of await relay.listDueOrOverdueWatches(undefined, 64, scope)) {
        if (!row.timedOut && Date.parse(row.nextPollAt) > Date.now()) continue;
        if (row.timedOut) timedOut.add(row.watch);
        const watches = groups.get(row.caseId) ?? [];
        watches.push(row.watch);
        groups.set(row.caseId, watches);
      }
      for (const [caseId, watches] of groups) {
        const c = await relay.getCase(caseId);
        if (c && c.status !== 'BLOCKED' && scope.channels.includes(c.originChannel)) cases.push({ ...c, watches });
      }
    } else {
      cases.push(...await relay.watchingCases(scope));
    }
    const checks: (() => Promise<void>)[] = [];
    for (const c of cases) {
      if (c.permissionDomain !== permissionDomain) continue;
      const closedGroups = new Set<string>();
      let writes = Promise.resolve();
      for (const w of c.watches) {
        if (options.canPollWatch && !options.canPollWatch(c, w)) continue;
        checks.push(async () => {
          if (w.barrier && closedGroups.has(w.barrier.groupId)) return;
          const due = timedOut.has(w) || Date.parse(w.timeoutAt) <= Date.now();
          const live = await options.checkLiveWatch?.(w).catch(() => undefined);
          // An adapter timeout cannot win an any barrier. Let expireOverdueWatches record it.
          if (!live?.terminal && (!due || w.kind === 'adapter' && w.barrier?.mode === 'any')) return;
          // Serialize only the results within this case. Another check may have won during the read.
          writes = writes.then(async () => {
            if (w.barrier && closedGroups.has(w.barrier.groupId)) return;
            const formatted = options.formatWatchMatch
              ? await options.formatWatchMatch(c, w, live, due)
              : {
                summary: live?.terminal ? live.summary : w.kind === 'timer' ? '约定的复查时间已到。' : '等待超时，结果仍未知。',
                payload: live?.data !== undefined ? { data: live.data } : undefined,
              };
            await relay.satisfyWatch(c.caseId, w.watchId, {
              dedupKey: digest([c.caseId, w.watchId, w.createdAt]),
              kind: 'WATCH_MATCH',
              payload: {
                summary: formatted.summary,
                sourceNoteId: w.metadata?.sourceNoteId,
                ...(formatted.payload ?? {}),
              },
            });
            if (w.barrier?.mode === 'any') closedGroups.add(w.barrier.groupId);
            matched++;
          });
          await writes;
        });
      }
    }
    const queue = checks.values();
    const workers = Array.from({ length: Math.min(8, checks.length) }, async () => {
      for (const check of queue) await check();
    });
    const failed = (await Promise.allSettled(workers)).find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    await drainWakeups();

    if (typeof relay.enqueueOverdueWatchWakeups === 'function') {
      await relay.enqueueOverdueWatchWakeups(
        undefined,
        32,
        scope,
      ).catch(err =>
        console.warn('OVERDUE_WATCH_ENQUEUE_FAILED', err instanceof Error ? err.message : 'UNKNOWN'));
    }
    if (typeof relay.expireOverdueWatches === 'function') {
      await relay.expireOverdueWatches(0, undefined, 32, scope).catch(err =>
        console.warn('WATCH_EXPIRE_FAILED', err instanceof Error ? err.message : 'UNKNOWN'));
    }
    await drainWakeups();
    return matched;
  }

  async function drainReconciles(): Promise<number> {
    if (!reconcileQueue || !executor || stopped) return 0;
    let processed = 0;
    for (;;) {
      if (stopped) break;
      const job = await reconcileQueue.claimNext(reconcileWorker, 30_000, undefined, scope);
      if (!job) break;
      processed++;
      try {
        const c = await executor.change(job.changeId);
        const expires = Date.parse(job.expiresAt);
        const latest = await reconcile(executor, job.changeId, { readOnly: true });
        if (expires > Date.now() && !pendingReconcile(latest)) {
          options.onReconcileCleanup?.(c.id);
          if (options.onReconcileSettled) {
            await options.onReconcileSettled(c, latest);
          } else {
            await options.onReconcileUpdate?.(c, latest, false);
            await onCardSettled(c, latest);
          }
          await reconcileQueue.settle(job.jobId, reconcileWorker, latest.execution, 'SETTLED');
          continue;
        }
        const nextDelay = delays[job.attempts] ?? delays.at(-1);
        if (nextDelay === undefined || Date.now() + 100 >= expires) {
          options.onReconcileCleanup?.(c.id);
          await options.onReconcileUpdate?.(c, latest, false);
          await onCardSettled(c, latest);
          await reconcileQueue.settle(job.jobId, reconcileWorker, latest.execution, 'EXPIRED');
          continue;
        }
        await reconcileQueue.reschedule(job.jobId, reconcileWorker, Math.min(nextDelay, expires - Date.now()), latest.execution);
      } catch (err) {
        console.warn('RECONCILE_JOB_FAILED', job.jobId, err instanceof Error ? err.message : 'UNKNOWN');
        const fallback = delays[Math.min(Math.max(0, job.attempts - 1), delays.length - 1)] ?? 5000;
        await reconcileQueue.reschedule(job.jobId, reconcileWorker, fallback, 'error').catch(e =>
          console.warn('RECONCILE_RESCHEDULE_FAILED', job.jobId, e instanceof Error ? e.message : 'UNKNOWN'));
      }
    }
    // Only sweep abandoned jobs after due work has been claimed. Leave live leases intact.
    if (!stopped && typeof reconcileQueue.expireOverdue === 'function') {
      await reconcileQueue.expireOverdue(new Date(Date.now() - 60_000).toISOString(), 64, scope).catch(e =>
        console.warn('RECONCILE_EXPIRE_FAILED', e instanceof Error ? e.message : 'UNKNOWN'));
    }
    return processed;
  }

  async function onCardSettled(c: PreparedChange, result: SettledCardResult, meta?: { sourceNoteId?: number }) {
    const { owner } = c;
    const identity = caseIdentity(owner, { sharedThread: options.sharedThreadSessions });
    if (options.deliveryStore && relay) {
      const record = await relay.findCaseByIdentity(identity).catch(() => {
        console.warn('DELIVERY_CASE_LOOKUP_FAILED');
        return undefined;
      });
      if (record) await recordExecution(options.deliveryStore, record.caseId, c, result);
    }
    const resolvedMeta = options.resolveContinuationMeta ? await options.resolveContinuationMeta(c, meta) : meta;
    await options.onCardSettled?.(c, result, resolvedMeta);
    if (!relay || options.autoContinueOnSettle === false) return;
    if (c.level && !visible(c.level, owner.audience)) return;
    const verify = () => options.verifyOrigin ? options.verifyOrigin(owner, resolvedMeta) : Promise.resolve(true);
    if (!await verify()) return;
    const record = await relay.ensureCase({
      ...identity,
      sessionId: 'session-' + randomUUID().replaceAll('-', ''),
      budget: { maxRepairCommits: 4 },
    });
    if (record.status === 'BLOCKED') return;
    const conversationRef = digest(['conversation', owner]);
    const key = 'settled-' + c.id + '-' + result.execution + '-' + result.delivery;
    let body = continuationBody(c, result);
    if (options.deliveryStore && executor) {
      const saved = await options.deliveryStore.getDelivery(record.caseId).catch(() => {
        console.warn('DELIVERY_READ_FAILED');
        return undefined;
      });
      if (saved?.delivery.permissionDomain === owner.permissionDomain) {
        const siblings: string[] = [];
        for (const id of saved.delivery.changeIds) {
          if (id === c.id) continue;
          try {
            const other = await executor.change(id);
            if (other.id !== id || other.level && !visible(other.level, owner.audience) ||
                digest(caseIdentity(other.owner, { sharedThread: options.sharedThreadSessions })) !== digest(identity)) continue;
            const status = await executor.status(id);
            siblings.push(`${id} ${status.execution}/${status.delivery}`);
          } catch {
            console.warn('SIBLING_STATUS_UNAVAILABLE');
          }
        }
        if (siblings.length) body += '\n同任务其余变更：' + siblings.join('，');
      }
    }
    if (outbox) {
      await outbox.enqueue({
        dedupKey: 'continuation:' + conversationRef + ':' + c.id + ':' + result.execution + ':' + result.delivery,
        caseId: record.caseId,
        permissionDomain: owner.permissionDomain,
        channel: owner.channel,
        destination: owner.topic + ':' + owner.threadScope,
        kind: 'continuation',
        payload: {
          changeId: c.id,
          owner,
          body,
          key,
          ...(resolvedMeta?.sourceNoteId ? { sourceNoteId: resolvedMeta.sourceNoteId } : {}),
        },
      });
      // A live worker drains this durable item separately. Never hold a reconcile
      // lease or a priority slot while waiting for another full model turn.
      if (!timers.length) await drainContinuations();
      return;
    }
    if (options.respondContinuation) {
      await runWithPriority('P0', () => options.respondContinuation!(owner, body, key, verify, resolvedMeta?.sourceNoteId));
    }
  }

  async function processInboxItem(item: ClaimedWebhook, source: string) {
    if (!inbox) return;
    try {
      const raw = item.payload as Record<string, unknown>;
      if (source !== channel || (raw?.kind === 'generic' && typeof raw.source === 'string' && raw.envelope)) {
        const targetSource = typeof raw?.source === 'string' ? raw.source : source;
        const spec = options.webhookSources?.get(targetSource);
        if (!spec || !raw?.envelope) {
          await inbox.markDone(item.eventKey, inboxWorker, true);
          return;
        }
        await dispatchGenericWebhook(spec, raw.envelope as GenericWebhookEnvelope, {
          relay,
          permissionDomain,
          limiter,
          onEvent: options.onGenericWebhook,
        });
        await inbox.markDone(item.eventKey, inboxWorker, false);
        await drainWakeups();
        return;
      }
      try {
        if (options.inboxPriority === 'manual') await options.handleInboxItem(raw);
        else await runWithPriority(options.inboxPriority ?? 'P0', () => options.handleInboxItem(raw));
        await inbox.markDone(item.eventKey, inboxWorker, false);
      } catch (err) {
        const code = err instanceof Error ? err.message : 'UNKNOWN';
        if (options.permanentInboxErrors?.has(code)) {
          console.warn('INBOX_PERMANENT_CONFLICT', item.eventKey, code);
          await inbox.markDone(item.eventKey, inboxWorker, true);
        } else {
          throw err;
        }
      }
    } catch (err) {
      const code = err instanceof Error ? err.message : 'INBOX_ERROR';
      console.warn('INBOX_DRAIN_RETRY', item.eventKey, code);
      await inbox.markFailed(item.eventKey, inboxWorker, code).catch(e =>
        console.warn('INBOX_FAIL_RECORD_FAILED', item.eventKey, e instanceof Error ? e.message : 'UNKNOWN'));
    }
  }

  function inboxKey(item: ClaimedWebhook, source: string) {
    const payload = item.payload as Record<string, unknown>;
    const msg = (payload?.kind === 'im' ? payload.message : payload) as Record<string, unknown>;
    const thread = msg?.threadScope ?? msg?.threadId;
    // Adapters that resolve threads after fetching a note serialize turns at that point.
    // Keep lifecycle events free to cancel an in-flight review.
    return msg?.topic || thread
      ? JSON.stringify([source, msg.projectId ?? msg.workspaceId, msg.topic, thread])
      : JSON.stringify([source, item.eventKey]);
  }

  const inboxLimit = Math.max(1, Math.min(32, Math.trunc(options.maxConcurrentInbox ?? 4) || 1));
  let kickInbox: (() => void) | undefined;
  async function pumpInbox(): Promise<number> {
    if (!inbox) return 0;
    const sources = [channel, ...(options.webhookSources?.keys() ?? [])];
    const active = new Set<Promise<void>>();
    const tails = new Map<string, Promise<void>>();
    let processed = 0, cursor = 0;
    try {
      while (!stopped) {
        // A new HTTP kick may arrive while all other workers are busy or an empty claim is in flight.
        const kick = Promise.withResolvers<void>();
        kickInbox = kick.resolve;
        let misses = 0;
        while (!stopped && active.size < inboxLimit && misses < sources.length) {
          const source = sources[cursor++ % sources.length];
          const item = await inbox.claimNext(inboxWorker, wakeLeaseMs, undefined, source);
          if (!item) { misses++; continue; }
          misses = 0;
          processed++;
          const key = inboxKey(item, source);
          const previous = tails.get(key) ?? Promise.resolve();
          const task = previous.then(() => processInboxItem(item, source)).finally(() => {
            active.delete(task);
            if (tails.get(key) === task) tails.delete(key);
            kickInbox?.();
          });
          active.add(task);
          tails.set(key, task);
        }
        if (!active.size) break;
        await kick.promise;
      }
      return processed;
    } finally {
      kickInbox = undefined;
      await Promise.allSettled(active);
    }
  }

  function drainInbox(): Promise<number> {
    if (stopped || !inbox) return Promise.resolve(0);
    kickInbox?.();
    return drainingInbox ??= pumpInbox().finally(() => { drainingInbox = undefined; });
  }

  let polling: Promise<number> | undefined;
  let drainingInbox: Promise<number> | undefined;
  let drainingOutbox: Promise<number> | undefined;
  let drainingContinuations: Promise<number> | undefined;
  let drainingReconciles: Promise<number> | undefined;
  let timers: NodeJS.Timeout[] = [];

  function start() {
    if (timers.length) return;
    if (relay) {
      timers.push(setInterval(() => {
        polling ??= pollWatches().catch(() => {
          console.error('RELAY_POLL_PENDING');
          return 0;
        }).finally(() => { polling = undefined; });
      }, options.pollIntervalMs ?? 15_000).unref());
    }
    if (inbox) {
      timers.push(setInterval(() => {
        if (drainingInbox) kickInbox?.();
        else void drainInbox().catch(() => console.error('INBOX_DRAIN_PENDING'));
      }, options.drainIntervalMs ?? 1000).unref());
    }
    if (outbox) {
      timers.push(setInterval(() => {
        drainingOutbox ??= drainOutbox().catch(() => {
          console.error('OUTBOX_DRAIN_PENDING');
          return 0;
        }).finally(() => { drainingOutbox = undefined; });
      }, options.drainIntervalMs ?? 1000).unref());
      timers.push(setInterval(() => {
        drainingContinuations ??= drainContinuations().catch(() => {
          console.error('CONTINUATION_DRAIN_PENDING');
          return 0;
        }).finally(() => { drainingContinuations = undefined; });
      }, options.drainIntervalMs ?? 1000).unref());
    }
    if (reconcileQueue && executor) {
      timers.push(setInterval(() => {
        drainingReconciles ??= drainReconciles().catch(() => {
          console.error('RECONCILE_DRAIN_PENDING');
          return 0;
        }).finally(() => { drainingReconciles = undefined; });
      }, options.reconcilePollMs ?? 2000).unref());
    }
  }

  async function close() {
    stopped = true;
    kickInbox?.();
    for (const timer of timers.splice(0)) clearInterval(timer);
    await Promise.all([polling, drainingInbox, drainingOutbox, drainingContinuations, drainingReconciles]);
  }

  return {
    limiter,
    runWithPriority,
    drainOutbox,
    drainContinuations,
    drainWakeups,
    drainInbox,
    drainReconciles,
    pollWatches,
    onCardSettled,
    start,
    close,
  };
}

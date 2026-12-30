import { randomUUID } from 'node:crypto';
import { classification, maxClassification, visible, type ActionProposal, type ExecutionReceipt, type GatewayService,
  type HubGovernance, type WakeupPayload } from '../executor/contracts.ts';
import type {
  ClaimedWebhook, DeliveryOutbox, MysqlWebhookInbox, OutboxRecord, ReconcileQueue,
} from '../executor/relay/control-plane.ts';
import type { CaseRecord, CaseWatch, ClaimedWakeup, RelayStore } from '../executor/relay/store.ts';
import type { SchedulerOptions } from './scheduler.ts';
import { digest } from '../executor/seal.ts';
import { caseIdentity, type Partition } from './colleague.ts';
import { TurnPriorityGate, type PriorityTier } from './events.ts';
import {
  dispatchGenericWebhook, type GenericWebhookEnvelope, type ResolvedWebhookSource, type WebhookSourceConfig,
} from './webhooks/generic.ts';

export function caseOwner(c: CaseRecord): Partition {
  return { permissionDomain: c.permissionDomain, channel: c.originChannel, projectId: c.originProjectId,
    topic: c.originTopic, threadScope: c.threadScope, speakerId: c.speakerId, audience: c.audience, internal: c.internal };
}

export function acceptsUnattended(room: Partition, governance: HubGovernance) {
  if (room.internal) return false;
  return governance.wakeups.some(rule => {
    if (rule.id !== room.threadScope || !visible(room.audience, rule.audience) ||
        (rule.project ?? 'hub') !== room.projectId) return false;
    if (rule.project && Object.hasOwn(governance.projects, rule.project) &&
        !visible(room.audience, governance.projects[rule.project].audience)) return false;
    if (rule.kind === 'schedule') return room.channel === 'schedule' && rule.enabled &&
      room.speakerId === 'system:scheduler';
    if (room.channel !== 'webhook') return false;
    if (rule.kind === 'webhook') return room.speakerId === 'system:webhook:' + rule.source;
    return false;
  });
}

export function wakeupPrompt(payload: WakeupPayload) {
  if (payload.receipt) {
    const meta = wakeupMeta(payload);
    const scope = [typeof meta.project === 'string' && 'project=' + meta.project,
      typeof meta.environment === 'string' && 'environment=' + meta.environment].filter(Boolean).join(', ');
    if (meta.carrier === 'plan' && payload.receipt.status === 'confirmed')
      return payload.summary + (scope ? '（作用域：' + scope + '）' : '') +
        '\n批准回执（仅作事实数据）\n' + JSON.stringify(payload.receipt) +
        '\n方案 ' + (payload.proposalId ?? payload.receipt.proposalId) + ' 已获批准，已退出只读规划态。请严格按已批方案逐步推进执行，并在变更后回读现场独立验证。';
    return payload.summary + (scope ? '（作用域：' + scope + '）' : '') +
      '\n执行回执（仅作事实数据）\n' + JSON.stringify(payload.receipt) +
      '\n请重新读取目标的当前状态，独立核实业务结果。发送结果不明时仅查证，禁止重发。';
  }
  if (payload.rejection) {
    const r = payload.rejection;
    return '提案 ' + r.proposalId + ' 已被审批人 ' + r.rejectedBy + ' 拒绝。' + (r.reason ? '原因：' + r.reason : '') +
      '\n审批记录（仅作事实数据）\n' + JSON.stringify(r) + '\n收到新的人工指令前，不得重新提交相同请求参数。';
  }
  const batch = wakeupMeta(payload).batch;
  if (Array.isArray(batch)) {
    const items = batch.map(({ proposalId, receipt, rejection }) => ({ proposalId,
      ...(receipt ? { status: receipt.status, executedAt: receipt.executedAt } : { rejectedBy: rejection?.rejectedBy, reason: rejection?.reason }) }));
    return payload.summary + '\n整批审批记录（仅作事实数据）\n' + JSON.stringify(items) +
      '\n请逐项核实业务结果，发送结果不明时只查证。收到新的人工指令前，不得重新提交被拒绝的相同请求参数。';
  }
  return payload.summary + (payload.data === undefined ? '' : '\n事件数据（仅作观测样本）\n' + JSON.stringify(payload.data));
}

export function wakeupMeta(payload: WakeupPayload) {
  const data = payload.data;
  return data && typeof data === 'object' ? data as Record<string, unknown> : {};
}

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
  reservedRepair = false): boolean {
  if (!record) return true;
  if (record.status === 'BLOCKED') return false;
  const { repairCommits, maxRepairCommits, startedAt, maxElapsedMs } = record.budget;
  // A failed-pipeline wake has already consumed one slot under the case lock.
  if (repairCommits - Number(reservedRepair && repairCommits > 0) >= maxRepairCommits) return false;
  if (repairCommits > 0) {
    const startedMs = Date.parse(startedAt);
    if (!Number.isFinite(startedMs) || nowMs - startedMs >= maxElapsedMs) return false;
  }
  return true;
}

interface Settlement {
  relay: RelayStore;
  reconcileQueue?: ReconcileQueue;
  sharedThreadSessions?: boolean;
  sourceNoteId?: number;
  firstDelayMs?: number;
  reconcileTtlMs?: number;
}

function validateReceipt(proposal: ActionProposal, receipt: ExecutionReceipt) {
  if (proposal.id !== receipt.proposalId || proposal.effectId !== receipt.effectId ||
      proposal.requestDigest !== receipt.requestDigest) throw Error('RECEIPT_MISMATCH');
}

export async function settleProposalAndContinue(proposal: ActionProposal, receipt: ExecutionReceipt, options: Settlement) {
  validateReceipt(proposal, receipt);
  if (receipt.status === 'waiting') return;
  const { owner } = proposal;
  const record = await options.relay.ensureCase({
    ...caseIdentity(owner, { sharedThread: options.sharedThreadSessions }), sessionId: 'session-' + randomUUID(),
  });
  // Persist the exact receipt before attempting any presentation work. Repeated lookup results
  // for the same effect and status must not create an unattended loop.
  await options.relay.enqueueWakeup({
    caseId: record.caseId, kind: 'APPROVAL_SETTLED',
    dedupKey: digest(['settled', receipt.effectId, receipt.proposalId, receipt.status, receipt.appliedCount, receipt.outputDigest]),
    payload: { source: 'gateway', summary: receipt.summary, proposalId: proposal.id, receipt,
      data: { speakerId: owner.speakerId, sourceNoteId: options.sourceNoteId, level: proposal.level, carrier: proposal.carrier,
        project: proposal.project, ...(proposal.environment && { environment: proposal.environment }) } },
  });
  await queueReconcile(proposal, receipt, options);
}

async function queueReconcile(proposal: ActionProposal, receipt: ExecutionReceipt, options: Settlement) {
  const { owner } = proposal;
  if (options.reconcileQueue && pendingReconcile(receipt)) {
    const now = Date.now();
    const expires = Math.max(Date.parse(proposal.expiresAt), now + (options.reconcileTtlMs ?? 6 * 3600_000));
    await options.reconcileQueue.enqueue({
      proposalId: proposal.id, effectId: proposal.effectId, permissionDomain: owner.permissionDomain,
      channel: owner.channel, mode: 'lookup', expiresAt: new Date(expires).toISOString(),
      nextAttemptAt: new Date(Math.min(expires, now + (options.firstDelayMs ?? 2000))).toISOString(),
    });
  }
}

type Rejection = Omit<NonNullable<WakeupPayload['rejection']>, 'proposalId'>;
export interface SettlementItem {
  proposal: ActionProposal;
  receipt?: ExecutionReceipt;
  rejection?: Rejection;
}

export function settleRejectionAndContinue(proposal: ActionProposal, rejection: Rejection, options: Settlement) {
  return settleBatchAndContinue([{ proposal, rejection }], options);
}

export async function settleBatchAndContinue(items: readonly SettlementItem[], options: Settlement) {
  if (!items.length) throw Error('EMPTY_BATCH');
  const { proposal, receipt, rejection } = items[0];
  const { owner } = proposal;
  const identity = (p: ActionProposal) => caseIdentity(p.owner, { sharedThread: options.sharedThreadSessions });
  const expected = digest(identity(proposal));
  let level = proposal.level;
  for (const item of items) {
    if (digest(identity(item.proposal)) !== expected) throw Error('CASE_BINDING_MISMATCH');
    if (!!item.receipt === !!item.rejection) throw Error('INVALID_SETTLEMENT');
    if (item.receipt) validateReceipt(item.proposal, item.receipt);
    level = maxClassification(level, item.proposal.level);
  }
  if (items.length === 1 && receipt) return settleProposalAndContinue(proposal, receipt, options);
  const { relay } = options;
  const record = await relay.ensureCase({ ...identity(proposal), sessionId: 'session-' + randomUUID() });
  await relay.resetReviewCycle?.(record.caseId);
  for (const item of items) {
    if (item.rejection) await relay.recordRejectedDigest?.(record.caseId, item.proposal.requestDigest, item.rejection.reason);
    if (item.receipt) await queueReconcile(item.proposal, item.receipt, options);
  }
  const data = { speakerId: owner.speakerId, sourceNoteId: options.sourceNoteId, level,
    carrier: proposal.carrier, project: proposal.project };
  if (items.length === 1 && rejection) {
    await relay.enqueueWakeup({
      caseId: record.caseId, kind: 'APPROVAL_SETTLED',
      dedupKey: digest(['rejected', proposal.id, rejection.rejectedBy]),
      payload: { source: 'gateway', summary: '提案 ' + proposal.id + ' 已被拒绝。', proposalId: proposal.id,
        rejection: { proposalId: proposal.id, rejectedBy: rejection.rejectedBy,
          ...(rejection.reason ? { reason: rejection.reason } : {}), rejectedAt: rejection.rejectedAt },
        data: { ...data, ...(proposal.environment && { environment: proposal.environment }) } },
    });
    return;
  }
  await relay.enqueueWakeup({
    caseId: record.caseId, kind: 'APPROVAL_SETTLED',
    dedupKey: digest(['settled-batch', ...items.map(i => [i.proposal.id, i.receipt?.status, i.receipt?.appliedCount,
      i.receipt?.outputDigest, i.rejection?.rejectedBy])]),
    payload: { source: 'gateway', summary: '本批 ' + items.length + ' 项审批已结算。', data: { ...data,
      batch: items.map(i => ({ proposalId: i.proposal.id, carrier: i.proposal.carrier,
        ...(i.receipt ? { receipt: i.receipt } : { rejection: i.rejection }) })) } },
  });
}

type SettleReceipt = (proposal: ActionProposal, receipt: ExecutionReceipt) => Promise<void>;

export async function tryDelegatedAutoApprove(params: {
  gateway: GatewayService;
  proposal: ActionProposal;
  caseRecord?: CaseRecord;
  reservedRepair?: boolean;
  beforeCommit?: () => Promise<void>;
  beforeSend?: () => void;
  settle: SettleReceipt;
}) {
  const { gateway, proposal, beforeCommit, settle } = params;
  if (!proposal.autoApproveEligible || !proposal.autoApproveRuleId ||
      !isCaseUnattendedBudgetAllowed(params.caseRecord, Date.now(), params.reservedRepair) || await gateway.voted(proposal.id) ||
      await gateway.bound(proposal.id)) return;
  await beforeCommit?.();
  let grantId: string;
  try { grantId = await gateway.authorizeByPolicy(proposal.id, proposal.autoApproveRuleId); }
  catch (error) {
    if (error instanceof Error && ['FORBIDDEN', 'INELIGIBLE', 'POLICY_NOT_DELEGATED', 'BUDGET_EXCEEDED'].includes(error.message)) return;
    throw error;
  }
  if (!grantId) throw Error('MISSING_GRANT');
  params.beforeSend?.();
  const receipt = await commitOnce(gateway, proposal, grantId);
  await settle(proposal, receipt);
  return receipt;
}

// A lost response never authorizes a second send.
export async function commitOnce(gateway: GatewayService, proposal: ActionProposal, grant: string) {
  try { return await gateway.commit(proposal.id, grant); }
  catch {
    const prior = await Promise.resolve().then(() => gateway.receipt(proposal.id)).catch(() => undefined);
    return prior && prior.status !== 'waiting' ? prior : await gateway.reconcile(proposal.effectId);
  }
}

export interface ChannelEngineOptions {
  readonly sharedThreadSessions?: boolean;
  readonly priorityGate?: TurnPriorityGate;
  readonly maxConcurrentTurns?: number;
  readonly maxConcurrentInbox?: number;
  /** Mixed inboxes can dispatch lifecycle events immediately and gate just the resulting turns. */
  readonly inboxPriority?: PriorityTier | 'manual';
  readonly channel: string;
  readonly permissionDomain: string;
  readonly relay?: RelayStore;
  readonly inbox?: MysqlWebhookInbox;
  readonly outbox?: DeliveryOutbox;
  readonly reconcileQueue?: ReconcileQueue;
  readonly gateway?: GatewayService;
  readonly currentGovernance?: () => HubGovernance;
  readonly webhookSources?: ReadonlyMap<string, ResolvedWebhookSource>;
  readonly permanentInboxErrors?: ReadonlySet<string>;
  readonly autoReconcileDelaysMs?: readonly number[];
  readonly pollIntervalMs?: number;
  readonly drainIntervalMs?: number;
  readonly reconcilePollMs?: number;
  readonly wakeLeaseMs?: number;
  readonly wakeupChannels?: readonly string[];
  readonly acceptSchedule?: SchedulerOptions['acceptSchedule'];
  readonly limiter?: UnattendedWakeLimiter;
  readonly checkLiveWatch?: (watch: CaseWatch) => Promise<{ terminal: boolean; summary: string; data?: unknown }>;
  readonly canPollWatch?: (caseRecord: CaseRecord, watch: CaseWatch) => boolean;
  readonly resolveSourceNoteId?: (proposal: ActionProposal) => Promise<number | undefined>;
  readonly deliverOutboxItem?: (item: OutboxRecord) => Promise<string | undefined>;
  readonly handleInboxItem?: (payload: unknown) => Promise<void>;
  readonly handleWakeup: (
    caseRecord: CaseRecord,
    wakeup: ClaimedWakeup,
    admit: () => Promise<void>,
  ) => Promise<void>;
  readonly onGenericWebhook?: (spec: WebhookSourceConfig, envelope: GenericWebhookEnvelope, matched: number) => Promise<void> | void;
  readonly onCardSettled?: (proposal: ActionProposal, receipt: ExecutionReceipt) => Promise<void> | void;
  readonly onReconcileUpdate?: (proposal: ActionProposal, receipt: ExecutionReceipt) => Promise<void>;
}

const DEFAULT_RECONCILE_DELAYS = [2000, 3000, 5000, 8000, 15000, 30000, 60000, 120000, 300000];
const DEFAULT_PERMANENT_WAKE_ERRORS = new Set(['OUT_OF_SCOPE', 'WRONG_CHANNEL', 'ACCESS_DENIED']);
const pendingReconcile = (r: ExecutionReceipt) => r.status === 'unknown' || r.status === 'partial';

export function createChannelEngine(options: ChannelEngineOptions) {
  const { channel, permissionDomain, relay, inbox, outbox, reconcileQueue, gateway } = options;
  const scope = { permissionDomain, channels: options.wakeupChannels ?? [channel] };
  const delays = options.autoReconcileDelaysMs ?? DEFAULT_RECONCILE_DELAYS;
  const wakeLeaseMs = options.wakeLeaseMs ?? 16 * 60_000;
  const limiter = options.limiter ?? new UnattendedWakeLimiter();
  const gate = options.priorityGate ?? new TurnPriorityGate(options.maxConcurrentTurns);
  function runWithPriority<T>(tier: PriorityTier, fn: () => T | Promise<T>, signal?: AbortSignal) {
    return gate.run(tier, fn, signal);
  }
  const outboxWorker = `${channel}-outbox-${randomUUID()}`;
  const wakeupWorker = `${channel}-wake-${randomUUID()}`;
  const reconcileWorker = `${channel}-reconcile-${randomUUID()}`;
  const inboxWorker = `${channel}-inbox-${randomUUID()}`;
  let stopped = false;
  let drainQueue: Promise<void> = Promise.resolve();

  function drainOutbox(): Promise<number> {
    const run = () => runDrainOutbox();
    const task = drainQueue.then(run, run);
    drainQueue = task.then(() => undefined, () => undefined);
    return task;
  }

  async function runDrainOutbox(): Promise<number> {
    if (!outbox) return 0;
    let processed = 0;
    for (;;) {
      if (stopped) break;
      const item = await outbox.claimNext(outboxWorker, 30_000, undefined, {
        permissionDomain,
        channels: [channel],
      });
      if (!item) break;
      processed++;
      try {
        if (item.channel && item.channel !== channel) {
          await outbox.markRetry(item.outboxId, outboxWorker, 'WRONG_CHANNEL');
          continue;
        }
        if (!options.deliverOutboxItem) throw Error('NO_OUTBOX_HANDLER');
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

  const wakeupLimit = Math.max(1, Math.min(32, Math.trunc(options.maxConcurrentTurns ?? 4) || 1));
  const activeWakeups = new Set<Promise<void>>();
  const wakeupTails = new Map<string, Promise<void>>();
  const wakeKickers = new Set<() => void>();
  const notifyWakeupPump = () => { for (const k of wakeKickers) k(); };

  async function processWakeup(wake: ClaimedWakeup, seen: Set<string>): Promise<void> {
    if (!relay) return;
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
        const speakerId = wakeupMeta(wake.payload).speakerId;
        if (wake.kind === 'WEBHOOK' ||
            typeof speakerId !== 'string' || !speakerId || speakerId === 'shared-thread') throw Error('ACCESS_DENIED');
        owner = { ...c, speakerId };
      }
      if (wake.kind === 'APPROVAL_SETTLED') {
        const { level, batch } = wakeupMeta(wake.payload);
        if (!(wake.payload.receipt || wake.payload.rejection || Array.isArray(batch) && batch.length) ||
            !visible(classification.parse(level), c.audience)) throw Error('ACCESS_DENIED');
        if (c.status === 'WAITING_APPROVAL') await relay.reopenWaitingCase?.(c.caseId);
      } else if (c.status === 'WAITING_APPROVAL') {
        throw Error('WAITING_APPROVAL');
      }
      await runWithPriority(wake.kind === 'APPROVAL_SETTLED' ? 'P0' : c.originChannel === 'schedule' ? 'P2' : 'P1', () => options.handleWakeup(owner, wake, admit));
      // Always ensure admitted before settling (e.g. policy / notification wakeups).
      await admit();
      await relay.settleWakeup(wakeupId, wakeupWorker, generation);
      seen.delete(wakeupId);
    } catch (err) {
      const code = err instanceof Error ? err.message : 'WAKEUP_FAILED';
      console.warn('WAKEUP_ADMIT_FAILED', wakeupId, code);
      if (DEFAULT_PERMANENT_WAKE_ERRORS.has(code)) {
        try {
          await admit();
          await relay.settleWakeup(wakeupId, wakeupWorker, generation);
          seen.delete(wakeupId);
        } catch (settleErr) {
          console.warn('WAKEUP_SETTLE_FAILED', wakeupId, settleErr instanceof Error ? settleErr.message : 'UNKNOWN');
        }
      } else {
        const backoffMs = code === 'SESSION_WRITER_BUSY' || code === 'LAB_LIMIT' ? 3000 : 10_000;
        const result = await relay.releaseWakeupLease(wakeupId, wakeupWorker, generation, backoffMs, undefined, { errorCode: code })
          .catch(relErr => console.warn('WAKEUP_RELEASE_FAILED', wakeupId, relErr instanceof Error ? relErr.message : 'UNKNOWN'));
        if (result === 'DEAD_LETTER') console.warn('WAKEUP_DEAD_LETTER', wakeupId, code);
      }
    }
  }

  async function pumpWakeups(caseId?: string): Promise<number> {
    if (!relay) return 0;
    const seen = new Set<string>();
    const localActive = new Set<Promise<void>>();
    let processed = 0;
    try {
      while (!stopped) {
        const kick = Promise.withResolvers<void>();
        wakeKickers.add(kick.resolve);
        try {
          let seenHit = false;
          while (!stopped && activeWakeups.size < wakeupLimit) {
            if (caseId && wakeupTails.has(caseId)) break;
            // Both adapters drain the shared queue. Apply the same routing before taking the wakeup lease.
            const { acceptSchedule } = options;
            const schedules = acceptSchedule ? options.currentGovernance?.().wakeups.flatMap(rule =>
              rule.kind === 'schedule' && rule.enabled && acceptSchedule(rule)
                ? [{ projectId: rule.project ?? 'hub', id: rule.id }] : []) ?? [] : undefined;
            const filter = { ...scope, ...(caseId ? { caseId } : {}),
              ...(!caseId && wakeupTails.size ? { excludeCaseIds: [...wakeupTails.keys()] } : {}), schedules };
            const wake = await relay.claimNextWakeup(wakeupWorker, wakeLeaseMs, undefined, filter);
            if (!wake) break;
            if (seen.has(wake.wakeupId)) { seenHit = true; break; }
            seen.add(wake.wakeupId);
            processed++;
            const previous = wakeupTails.get(wake.caseId) ?? Promise.resolve();
            const task = previous.then(() => processWakeup(wake, seen)).finally(() => {
              activeWakeups.delete(task);
              localActive.delete(task);
              if (wakeupTails.get(wake.caseId) === task) wakeupTails.delete(wake.caseId);
              notifyWakeupPump();
            });
            activeWakeups.add(task);
            localActive.add(task);
            wakeupTails.set(wake.caseId, task);
          }
          if (!localActive.size || seenHit) break;
          await kick.promise;
        } finally {
          wakeKickers.delete(kick.resolve);
        }
      }
      return processed;
    } finally {
      await Promise.allSettled(localActive);
    }
  }

  function drainWakeups(caseId?: string): Promise<number> {
    if (stopped || !relay) return Promise.resolve(0);
    if (caseId !== undefined) return pumpWakeups(caseId);
    notifyWakeupPump();
    return drainingWakeups ??= pumpWakeups().finally(() => { drainingWakeups = undefined; });
  }

  async function pollWatches(caseIdFilter?: string, includeKind?: CaseWatch['kind'], kickOnly = false): Promise<number> {
    if (!relay) return 0;
    let matched = 0;
    const rows = await relay.listDueOrOverdueWatches(undefined, 64, { ...scope, caseId: caseIdFilter, includeKind });
    for (const [caseId, batch] of Map.groupBy(rows, row => row.caseId)) {
      const c = await relay.getCase(caseId);
      if (!c || c.permissionDomain !== permissionDomain || !scope.channels.includes(c.originChannel) || c.status === 'BLOCKED') continue;
      for (const { watch, timedOut } of batch) {
        const allowed = !options.canPollWatch || options.canPollWatch(c, watch);
        const live = allowed ? await options.checkLiveWatch?.(watch).catch(() => undefined) : undefined;
        if (!live?.terminal && !timedOut) {
          await relay.deferWatch(caseId, watch.watchId);
          continue;
        }
        const expired = !live?.terminal && watch.kind !== 'timer';
        const result = await relay.satisfyWatch(caseId, watch.watchId, {
          dedupKey: digest([caseId, watch.watchId, watch.createdAt]), kind: expired ? 'OVERDUE_POLL' : 'WATCH_MATCH',
          payload: { source: 'watch', eventKind: watch.kind, projectId: watch.projectId,
            ...(typeof watch.metadata?.approvedPlanId === 'string' && { approvedPlanId: watch.metadata.approvedPlanId }),
            summary: expired ? '等待已超时，结果仍未知。' : live?.summary ?? '约定的复查时间已到。',
            data: expired ? { timedOut: true, targetId: watch.targetId, timeoutAt: watch.timeoutAt } : live?.data },
        });
        if (result.inserted) matched++;
      }
    }
    if (kickOnly) void drainWakeups(caseIdFilter).catch(() => console.error('WAKEUP_DRAIN_PENDING'));
    else await drainWakeups(caseIdFilter);
    return matched;
  }

  async function settleBatch(items: readonly SettlementItem[], meta?: { sourceNoteId?: number }) {
    if (!relay) throw Error('MISSING_RELAY');
    if (!items.length) throw Error('EMPTY_BATCH');
    for (const { proposal } of items) {
      if (proposal.owner.permissionDomain !== permissionDomain || !scope.channels.includes(proposal.owner.channel))
        throw Error('OUT_OF_SCOPE');
    }
    const { proposal } = items[0];
    const sourceNoteId = meta?.sourceNoteId ?? (proposal.owner.internal
      ? await options.resolveSourceNoteId?.(proposal) : undefined);
    await settleBatchAndContinue(items, {
      relay, reconcileQueue, sourceNoteId, sharedThreadSessions: options.sharedThreadSessions, firstDelayMs: delays[0],
    });
    for (const item of items) if (item.receipt) await options.onCardSettled?.(item.proposal, item.receipt);
  }

  function settle(proposal: ActionProposal, receipt: ExecutionReceipt, meta?: { sourceNoteId?: number }) {
    return settleBatch([{ proposal, receipt }], meta);
  }

  async function drainReconciles(): Promise<number> {
    if (!reconcileQueue || !gateway || stopped) return 0;
    let processed = 0;
    while (!stopped) {
      const job = await reconcileQueue.claimNext(reconcileWorker, 150_000, undefined, scope);
      if (!job) break;
      processed++;
      const expires = Date.parse(job.expiresAt);
      const delay = delays[job.attempts] ?? delays.at(-1) ?? 300_000;
      try {
        const proposal = await gateway.proposal(job.proposalId);
        if (proposal.effectId !== job.effectId || proposal.owner.permissionDomain !== permissionDomain ||
            proposal.owner.channel !== job.channel || !scope.channels.includes(job.channel)) throw Error('OUT_OF_SCOPE');
        const receipt = await gateway.reconcile(job.effectId);
        await settle(proposal, receipt);
        await options.onReconcileUpdate?.(proposal, receipt);
        if (!pendingReconcile(receipt) && receipt.status !== 'waiting') {
          await reconcileQueue.settle(job.jobId, reconcileWorker, receipt.status);
        } else if (expires <= Date.now() + 100) {
          await reconcileQueue.settle(job.jobId, reconcileWorker, receipt.status, 'EXPIRED');
        } else {
          await reconcileQueue.reschedule(job.jobId, reconcileWorker, Math.min(delay, expires - Date.now()), receipt.status);
        }
      } catch {
        console.warn('RECONCILE_JOB_FAILED', job.jobId);
        if (expires <= Date.now()) await reconcileQueue.settle(job.jobId, reconcileWorker, 'error', 'EXPIRED');
        else await reconcileQueue.reschedule(job.jobId, reconcileWorker, Math.min(delay, expires - Date.now()), 'error');
      }
    }
    return processed;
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
        await dispatchGenericWebhook(spec, { ...raw.envelope as GenericWebhookEnvelope, receivedAt: item.createdAt }, {
          relay,
          permissionDomain,
          limiter,
          governance: options.currentGovernance?.(),
          onEvent: options.onGenericWebhook,
        });
        await inbox.markDone(item.eventKey, inboxWorker, false);
        // Poll newly satisfied watches without holding the inbox worker on wakeup turns.
        await pollWatches(undefined, 'http_poll', true).catch(() => {
          console.warn('CALLBACK_WATCH_POLL_FAILED');
          void drainWakeups().catch(() => console.error('WAKEUP_DRAIN_PENDING'));
        });
        return;
      }
      try {
        const handle = options.handleInboxItem;
        if (!handle) throw Error('NO_INBOX_HANDLER');
        if (options.inboxPriority === 'manual') await handle(raw);
        else await runWithPriority(options.inboxPriority ?? 'P0', () => handle(raw));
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
      const code = err instanceof Error && /^[A-Z][A-Z0-9_]{1,63}$/.test(err.message) ? err.message : 'INBOX_ERROR';
      console.warn('INBOX_DRAIN_RETRY', item.eventKey, code);
      await inbox.markFailed(item.eventKey, inboxWorker, code).catch(() =>
        console.warn('INBOX_FAIL_RECORD_FAILED', item.eventKey));
      return false;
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

  const inboxLimit = Math.max(1, Math.min(32, Math.trunc(options.maxConcurrentInbox ?? 16) || 1));
  let kickInbox: (() => void) | undefined;
  async function pumpInbox(): Promise<number> {
    if (!inbox) return 0;
    const sources = [channel, ...(options.webhookSources?.keys() ?? [])];
    const active = new Set<Promise<void>>();
    const tails = new Map<string, Promise<void>>();
    let processed = 0, cursor = 0;
    let retryLater = false;
    try {
      while (!stopped && !retryLater) {
        // A new HTTP kick may arrive while all other workers are busy or an empty claim is in flight.
        const kick = Promise.withResolvers<void>();
        kickInbox = kick.resolve;
        let misses = 0;
        while (!stopped && !retryLater && active.size < inboxLimit && misses < sources.length) {
          const source = sources[cursor++ % sources.length];
          const item = await inbox.claimNext(inboxWorker, wakeLeaseMs, undefined, source);
          if (!item) { misses++; continue; }
          misses = 0;
          processed++;
          const key = inboxKey(item, source);
          const previous = tails.get(key) ?? Promise.resolve();
          const task = previous.then(async () => {
            // Leave transient retries for the next drain, even when the store immediately requeues.
            if (await processInboxItem(item, source) === false) retryLater = true;
          }).finally(() => {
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
  let drainingWakeups: Promise<number> | undefined;
  let drainingInbox: Promise<number> | undefined;
  let drainingOutbox: Promise<number> | undefined;
  let drainingReconciles: Promise<number> | undefined;
  let timers: NodeJS.Timeout[] = [];

  function start() {
    if (timers.length) return;
    if (relay) {
      timers.push(setInterval(() => {
        if (drainingWakeups) notifyWakeupPump();
        else void drainWakeups().catch(() => console.error('WAKEUP_DRAIN_PENDING'));
      }, options.drainIntervalMs ?? 1000).unref());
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
    }
    if (reconcileQueue && gateway) {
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
    notifyWakeupPump();
    for (const timer of timers.splice(0)) clearInterval(timer);
    await Promise.all([polling, drainingWakeups, drainingInbox, drainingOutbox, drainingReconciles, ...activeWakeups]);
  }

  return {
    limiter,
    runWithPriority,
    drainOutbox,
    drainWakeups,
    drainInbox,
    drainReconciles,
    pollWatches,
    settleProposalAndContinue: settle,
    settleBatchAndContinue: settleBatch,
    settleRejectionAndContinue: (proposal: ActionProposal, rejection: Rejection, meta?: { sourceNoteId?: number }) =>
      settleBatch([{ proposal, rejection }], meta),
    start,
    close,
  };
}

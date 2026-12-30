import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { memoryPartition, sessionPlanActive, threadHistoryPartition } from '../executor/lab/memory.ts';
import { barrierResult, type CasePlanState, type CaseRecord, type CaseWatch, type RelayStore } from '../executor/relay/store.ts';
import type { SessionWriterLeaseStore } from '../executor/relay/control-plane.ts';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import type { LabConfig, LabHistorySync, openLab } from '../executor/lab/workspace.ts';
import { startGatewaySocketServer } from '../executor/gateway/socket-server.ts';
import { evaluateJevProposal, type JevConfig } from '../executor/jev.ts';
import { isStrictRead } from '../executor/gateway/classifier.ts';
import { commitOnce, wakeupMeta } from './engine.ts';
import { isPlanCommand } from './events.ts';
import { digest } from '../executor/seal.ts';
import { gatewayActionRequestSchema, PROPOSAL_ID_RE, type WakeupPayload,
  visible, watchSpecSchema, type GatewayService, type HubSnapshot, type Partition,
  type WatchSpec, type ActionProposal, type ExecutionReceipt, type GatewayDispatchResult } from '../executor/contracts.ts';
import { computeSessionKey, computeThreadSessionKey, outcomeFromRunResult, RuntimeBridge, SessionStore,
  type ActiveSessionLease } from '../runtime/src/index.ts';
export type { Partition } from '../executor/contracts.ts';

function watchResult(status: 'ok' | 'unavailable', summary: string, details: { data: unknown }) {
  return { status, summary, ...details };
}

function sharesThread(p: Partition, enabled?: boolean) {
  return enabled === true && !['schedule', 'webhook'].includes(p.channel);
}

export function caseIdentity(p: Partition, options?: { sharedThread?: boolean }) {
  return { originChannel: p.channel, originProjectId: String(p.projectId), originTopic: p.topic,
    threadScope: p.threadScope, permissionDomain: p.permissionDomain,
    speakerId: sharesThread(p, options?.sharedThread) ? 'shared-thread' : p.speakerId,
    audience: p.audience, internal: p.internal };
}

export function partition(p: Partition) {
  return JSON.stringify([p.channel, p.permissionDomain, p.projectId, p.topic, p.threadScope, p.speakerId, p.audience, p.internal]);
}

export function roomPartition(p: Partition, sharedThread = false) {
  return sharesThread(p, sharedThread) ? computeThreadSessionKey(p) : partition(p);
}

export function answer(result: RunResult, planId?: string) {
  const outcome = outcomeFromRunResult(result, planId && result.finishReason === 'completed'
    ? { waitId: planId, kind: 'approval' } : undefined);
  if (outcome.kind === 'waiting') return outcome.body || '已提交实施方案（' + outcome.waitId + '），待审批通过后按方案推进。';
  if (outcome.kind === 'completed') return outcome.body;
  if (outcome.kind === 'blocked' && outcome.reason === 'NO_ANSWER') throw Error('NO_ANSWER');
  throw Error('INCOMPLETE_TURN');
}

type ApprovedPlan = { proposalId: string; plan: string; approvers: string[] };

function validProposalId(id: unknown): id is string {
  return typeof id === 'string' && PROPOSAL_ID_RE.test(id);
}

function settledProposals(payload: WakeupPayload) {
  const batch = wakeupMeta(payload).batch;
  const items = Array.isArray(batch) ? [payload, ...batch] : [payload];
  return items.filter(item => validProposalId(item?.proposalId)) as Array<{
    proposalId: string; receipt?: ExecutionReceipt; rejection?: unknown;
  }>;
}

export interface ColleagueRuntimeOptions {
  jev?: JevConfig;
  sharedThreadSessions?: boolean;
  currentHub?: () => HubSnapshot | undefined;
  onDispatchReceipt?: (proposal: ActionProposal, receipt: ExecutionReceipt, sourceNoteId?: number) => Promise<void>;
  resolveProjectConfig?: (projectId: number | string) => {
    labImage?: string;
    labResources?: LabConfig['labResources'];
    maxWatchTimeoutSeconds?: number;
  } | undefined;
  sessionLeases?: SessionWriterLeaseStore;
  writerOwner?: string;
  writerLeaseMs?: number;
  writerBusyRetryMs?: number;
  writerBusyMaxWaitMs?: number;
  maxConcurrentLabs?: number;
  labWaitTimeoutMs?: number;
  leaseRenewIntervalMs?: number;
  sessionStore?: SessionStore;
  runtimeBridge?: RuntimeBridge;
  historySync?: LabHistorySync;
  resolveLabImage?: (projectId: number | string) => string | undefined;
  resolveCommitments?: (p: Partition, record?: CaseRecord) => Promise<readonly string[]> | readonly string[];
  canAccessRepo?: LabConfig['canAccessRepo'];
  resolveRepoRemote?: LabConfig['resolveRepoRemote'];
}

type Lab = Awaited<ReturnType<typeof openLab>>;
type Check = () => Promise<boolean>;
type HumanInstruction = { speakerId: string; instruction: string; priorContext?: string };
type GatedResult = Extract<GatewayDispatchResult, { outcome: 'gated' }>;
interface Room {
  sessionId: string;
  record?: CaseRecord;
  owner: Partition;
  epoch: number;
  revision?: string;
  sourceNoteId?: number;
  readOnly?: boolean;
  onMutation?: () => void;
  inflight: Set<Promise<unknown>>;
  currentInput?: HumanInstruction;
  currentPlan?: ApprovedPlan;
  currentSignal?: AbortSignal;
  accepting?: boolean;
  currentRejectedDigests?: Readonly<Record<string, string>>;
  lab: Lab;
  check: Check;
  timer: NodeJS.Timeout;
  references: Map<string, GatedResult>;
  settledByJev: Map<string, GatedResult>;
  closeSocket?: () => Promise<void>;
}

const MAX_TRACKED_PROPOSALS = 16;

async function wait(ms: number, signal?: AbortSignal) {
  try { await delay(ms, undefined, { signal }); }
  finally { signal?.throwIfAborted(); }
}

export class Colleague {
  private rooms = new Map<string, Room>();
  private opening = 0;
  private queue = new Map<string, Promise<unknown>>();
  private readonly planStates = new Map<string, CasePlanState>();
  private lastHumanInstructions = new Map<string, HumanInstruction>();
  private caseProposals = new Map<string, string[]>();
  private readonly writerOwner: string;
  private readonly writerLeaseMs: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly sessionStore: SessionStore;
  private readonly runtimeBridge: RuntimeBridge;

  constructor(
    private readonly config: LabConfig,
    readonly gateway?: GatewayService,
    private readonly relay?: RelayStore,
    private readonly checkLiveWatch?: (watch: CaseWatch) => Promise<{ terminal: boolean; summary: string; data?: unknown }>,
    private readonly runtimeOpts: ColleagueRuntimeOptions = {},
  ) {
    this.writerOwner = runtimeOpts.writerOwner ?? config.writerOwner ?? 'colleague-' + randomUUID();
    this.writerLeaseMs = runtimeOpts.writerLeaseMs ?? 16 * 60_000;
    this.leaseRenewIntervalMs = runtimeOpts.leaseRenewIntervalMs ?? Math.max(1000, Math.floor(this.writerLeaseMs / 3));
    this.sessionStore = runtimeOpts.sessionStore ?? config.sessionStore ?? new SessionStore(runtimeOpts.sessionLeases ?? config.sessionLeaseStore);
    this.runtimeBridge = runtimeOpts.runtimeBridge ?? config.runtimeBridge ?? new RuntimeBridge(this.writerOwner);
  }

  private cachePlanState(key: string, state: CasePlanState) {
    this.planStates.set(key, state);
    if (this.planStates.size > 256) {
      for (const [idle, cached] of this.planStates) {
        if (cached.active || this.queue.has(idle)) continue;
        this.planStates.delete(idle);
        break;
      }
    }
  }

  private async setPlanState(key: string, record: CaseRecord | undefined, state: CasePlanState) {
    // Tighten immediately. Only release a lock once the durable update succeeds.
    if (state.active) this.cachePlanState(key, state);
    if (record) await this.relay?.setPlanState?.(record.caseId, state);
    if (!state.active) this.cachePlanState(key, state);
  }

  private async roomPlan(planId: string, key: string, sharedThread: boolean, p: Partition, sessionId: string) {
    if (!this.gateway || !validProposalId(planId)) return;
    const proposal = await this.gateway.proposal(planId);
    if (proposal.id !== planId || proposal.carrier !== 'plan' || proposal.frozenRequest.carrier !== 'plan' ||
        roomPartition(proposal.owner, sharedThread) !== key || !visible(proposal.level, p.audience) ||
        proposal.sessionId && proposal.sessionId !== sessionId) return;
    return proposal.frozenRequest.plan;
  }

  private async resolveApprovedPlan(planId: string, key: string, sharedThread: boolean, p: Partition,
    sessionId: string): Promise<ApprovedPlan | undefined> {
    if (!this.gateway) return;
    const plan = await this.roomPlan(planId, key, sharedThread, p, sessionId);
    if (!plan) return;
    const receipt = await this.gateway.receipt(planId);
    if (receipt?.status !== 'confirmed' || receipt.proposalId !== planId) return;
    const votes = await this.gateway.votes(planId);
    const approvers = votes.filter(v => !v.policyRef && v.approver.trim()).map(v => v.approver);
    if (approvers.length) return { proposalId: planId, plan, approvers };
  }

  private trackProposal(key: string, proposalId: string) {
    const existing = (this.caseProposals.get(key) ?? []).filter(id => id !== proposalId);
    existing.push(proposalId);
    if (existing.length > MAX_TRACKED_PROPOSALS) existing.splice(0, existing.length - MAX_TRACKED_PROPOSALS);
    this.caseProposals.set(key, existing);
  }

  private async collectCommitments(key: string, p: Partition, sharedThread: boolean, sessionId: string, record?: CaseRecord): Promise<string[]> {
    const items: string[] = [];
    if (this.runtimeOpts.resolveCommitments) {
      const resolved = await Promise.resolve(this.runtimeOpts.resolveCommitments(p, record)).catch(() => []);
      for (const entry of resolved) if (entry.trim()) items.push(entry);
    }
    const proposalIds = new Set(this.caseProposals.get(key));
    if (this.gateway) for (const id of proposalIds) {
      const proposal = await this.gateway.proposal(id);
      if (roomPartition(proposal.owner, sharedThread) !== key || !visible(proposal.level, p.audience) ||
          proposal.sessionId && proposal.sessionId !== sessionId) continue;
      const receipt = await this.gateway.receipt(id);
      const scope = [proposal.project && 'project=' + proposal.project,
        proposal.environment && 'environment=' + proposal.environment].filter(Boolean).join(',');
      items.push(id + (scope ? '(' + scope + ')' : '') + ' ' + (receipt?.status ?? 'waiting'));
    }
    if (record?.watches.length) {
      for (const w of record.watches.filter(w => record.speakerId !== 'shared-thread' ||
          w.metadata?.speakerId === p.speakerId).slice(0, 8)) {
        items.push(`watch ${w.watchId} (${w.kind}:${w.targetId}): timeoutAt=${w.timeoutAt}`);
      }
    }
    return items;
  }

  private async acquireWriter(store: SessionWriterLeaseStore, key: string, record?: CaseRecord, signal?: AbortSignal) {
    const deadline = Date.now() + (this.runtimeOpts.writerBusyMaxWaitMs ?? 30_000);
    let backoff = Math.max(1, this.runtimeOpts.writerBusyRetryMs ?? 100);
    for (;;) {
      signal?.throwIfAborted();
      try {
        return await store.acquire(key, this.writerOwner, this.writerLeaseMs, undefined,
          record ? { sessionId: record.sessionId, caseId: record.caseId } : undefined);
      } catch (err) {
        signal?.throwIfAborted();
        const remaining = deadline - Date.now();
        if (!(err instanceof Error) || err.message !== 'SESSION_WRITER_BUSY' || remaining <= 0) throw err;
        await wait(Math.min(remaining, backoff), signal);
        backoff = Math.min(2000, backoff * 2);
      }
    }
  }

  private repoAccess(p: Partition): Pick<LabConfig, 'canAccessRepo' | 'resolveRepoRemote'> {
    const { canAccessRepo, resolveRepoRemote } = this.runtimeOpts;
    return {
      ...(canAccessRepo && { canAccessRepo: async (repo, speakerId, audience) => {
        if (speakerId !== p.speakerId || audience !== p.audience ||
            (p.channel === 'webhook' || p.channel === 'schedule') && repo.project !== p.projectId) return false;
        return canAccessRepo(repo, speakerId, audience);
      } }),
      ...(resolveRepoRemote && { resolveRepoRemote }),
    };
  }

  async ask(p: Partition, input: string, verify: Check,
    onProposal?: (id: string, result: GatedResult) => void,
    sourceNoteId?: number,
    options?: { onMutation?: () => void; signal?: AbortSignal; sharedThreadSessions?: boolean; readOnly?: boolean;
      continuation?: boolean; wakePayload?: WakeupPayload; jevInstruction?: string; jevContext?: string }) {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const sharedThread = sharesThread(p, options?.sharedThreadSessions ?? this.runtimeOpts.sharedThreadSessions);
    const key = roomPartition(p, sharedThread);
    const task = (this.queue.get(key) ?? Promise.resolve()).then(async () => {
      signal?.throwIfAborted();
      if (!await verify()) throw Error('ACCESS_DENIED');
      const relay = this.relay;
      const record = await relay?.ensureCase({ ...caseIdentity(p, { sharedThread }), sessionId: 'session-' + randomUUID().replaceAll('-', '') });
      const sessionKey = sharedThread ? computeThreadSessionKey(p) : computeSessionKey(p);
      const sessionId = record?.sessionId ?? 'session-' + sessionKey.slice(0, 32);
      const limit = this.runtimeOpts.maxConcurrentLabs ?? 16;
      const hubSnapshot = this.runtimeOpts.currentHub?.() ?? this.config.hubSnapshot;
      const revision = hubSnapshot?.revision;
      const leaseStore = this.runtimeOpts.sessionLeases;
      const lease = leaseStore ? await this.acquireWriter(leaseStore, sessionKey, record, signal) : undefined;
      const writerEpoch = lease?.sessionWriterEpoch ?? record?.sessionWriterEpoch ?? 1;
      const activeLease: ActiveSessionLease | undefined = lease
        ? { sessionKey, writerOwner: this.writerOwner, epoch: lease.sessionWriterEpoch }
        : undefined;
      let leaseLost = false;
      let renewTimer: NodeJS.Timeout | undefined;
      if (leaseStore && lease && typeof leaseStore.renew === 'function') {
        renewTimer = setInterval(() => {
          void leaseStore.renew(sessionKey, this.writerOwner, lease.sessionWriterEpoch, this.writerLeaseMs).catch(err => {
            leaseLost = true;
            console.warn('SESSION_LEASE_RENEW_FAILED', sessionKey.slice(0, 12), err instanceof Error ? err.message : 'UNKNOWN');
          });
        }, this.leaseRenewIntervalMs).unref();
      }
      const getRoom = async (): Promise<Room> => {
        signal?.throwIfAborted();
        const room = this.rooms.get(key);
        if (room) {
          if (room.owner.speakerId === p.speakerId && room.sessionId === sessionId && room.revision === revision &&
              (!lease || room.epoch + 1 === writerEpoch) && Date.now() < room.lab.expiresAt) {
            room.epoch = writerEpoch;
            room.record = record;
            return room;
          }
          await this.drop(key);
        }
        const deadline = Date.now() + (this.runtimeOpts.labWaitTimeoutMs ?? 5000);
        let idle: string | undefined;
        while (this.rooms.size + this.opening >= limit) {
          idle = [...this.rooms.keys()].find(k => !this.queue.has(k));
          if (idle) break;
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw Error('LAB_LIMIT');
          await wait(Math.min(50, remaining), signal);
        }
        signal?.throwIfAborted();
        this.opening++;
        const canceledProposals = new Set<string>();
        let lab: Lab;
        let closeSocket: (() => Promise<void>) | undefined;
        const references: Room['references'] = new Map();
        try {
          if (idle) await this.drop(idle);
          signal?.throwIfAborted();
          const checkActive = async (expected?: Check) => {
            const active = this.rooms.get(key);
            const check = active?.check;
            if (!active?.accepting || active.references !== references ||
                expected && expected !== check || !await check?.() || !active.accepting ||
                check !== active.check || this.rooms.get(key) !== active) throw Error('ACCESS_DENIED');
            return active;
          };
          const runtimeOpts = this.runtimeOpts;
          const { onDispatchReceipt, jev } = runtimeOpts;
          const gateway = this.gateway;
          const serviceSummaries = gateway ? await gateway.listServices(p) : undefined;
          const scoped: GatewayService | undefined = gateway && {
            hubInfo: () => gateway.hubInfo(),
            async listServices() { await checkActive(); return gateway.listServices(p); },
            async sessionReadMark() { await checkActive(); return gateway.sessionReadMark(sessionId); },
            dispatch: async (_owner, _session, request, meta) => {
              const active = await checkActive();
              const read = isStrictRead(request);
              if (this.planStates.get(key)?.active && request.carrier !== 'plan' && !read)
                return { outcome: 'denied', tier: 'DENY', reason: 'PLAN_MODE_READ_ONLY' };
              if (active.readOnly && !read) {
                return { outcome: 'denied', tier: 'DENY', reason: 'READ_ONLY_REVIEW' };
              }
              if (!active.readOnly && active.currentRejectedDigests) {
                const parsed = gatewayActionRequestSchema.safeParse(request);
                if (parsed.success && Object.hasOwn(active.currentRejectedDigests, digest(parsed.data)))
                  return { outcome: 'denied', tier: 'DENY', reason: 'PREVIOUSLY_REJECTED' };
              }
              const { check: turn, sourceNoteId, onMutation, inflight } = active;
              const call = (async () => {
                let result: GatewayDispatchResult;
                try { result = await gateway.dispatch(p, sessionId, request, meta); }
                catch (error) {
                  // No result means the write may already have reached its target.
                  if (!read) onMutation?.();
                  throw error;
                }
                const mutated = (result.outcome === 'executed' && !result.read) ||
                  (result.outcome === 'denied' && result.reason === 'SEND_UNCERTAIN') ||
                  (result.outcome === 'gated' && result.receipt && result.receipt.status !== 'waiting');
                if (mutated) onMutation?.();
                if (result.outcome === 'gated') {
                  const { proposal } = result;
                  if (partition(proposal.owner) !== partition(p)) throw Error('OWNER_CHANGED');
                  if (proposal.carrier === 'plan')
                    await this.setPlanState(key, active.record, { active: true, pendingPlanId: proposal.id });
                  let settledInTurnByJev = false;
                  if (proposal.carrier !== 'plan' && !result.receipt && !proposal.autoApproveEligible && proposal.autoApproveRuleId === undefined &&
                      jev && !active.readOnly && active.accepting && active.check === turn && active.currentInput &&
                      !['schedule', 'webhook'].includes(p.channel) && proposal.minApprovers === 1) {
                    const hub = runtimeOpts.currentHub?.() ?? this.config.hubSnapshot;
                    if (hub && !hub.isBootstrap) {
                      const speakerRef = p.channel + ':' + p.speakerId;
                      const approvers = active.currentPlan?.approvers;
                      const matchedApprover = approvers?.find(ref => proposal.eligibleApprovers.includes(ref)) ?? speakerRef;
                      if (proposal.eligibleApprovers.includes(matchedApprover)) {
                        const verdict = await evaluateJevProposal(jev, {
                          userInstruction: active.currentInput.instruction, priorContext: active.currentInput.priorContext,
                          speakerRef: matchedApprover, proposal,
                        }, active.currentSignal);
                        const sameTurn = () => active.accepting && active.check === turn &&
                          this.rooms.get(key) === active && !this.planStates.get(key)?.active && !active.currentSignal?.aborted;
                        if (verdict?.decision === 'allow' && sameTurn() && await turn() && sameTurn()) {
                          let grantId: string | undefined;
                          try { grantId = await gateway.authorizeAutoReview(proposal.id, 'jev:' + matchedApprover); }
                          catch { grantId = undefined; }
                          if (grantId && sameTurn() && await turn() && sameTurn()) {
                            onMutation?.();
                            const receipt = await commitOnce(gateway, proposal, grantId);
                            result = { ...result, autoApproved: true, receipt };
                            settledInTurnByJev = true;
                            this.trackProposal(key, proposal.id);
                          }
                        }
                      }
                    }
                  }
                  // Keep terminal receipts for recovery until the Lab delivers its answer.
                  if (settledInTurnByJev && result.receipt && ['confirmed', 'failed', 'stale'].includes(result.receipt.status)) {
                    active.settledByJev.set(proposal.id, result);
                  } else {
                    if (active.check === turn && (active.accepting || result.receipt)) references.set(proposal.id, result);
                    if (result.receipt && result.receipt.status !== 'waiting')
                      await onDispatchReceipt?.(proposal, result.receipt, sourceNoteId);
                  }
                  if (!active.accepting || active.check !== turn) throw Error('ACCESS_DENIED');
                }
                return result;
              })();
              if (!read) {
                const tracked = call.then(() => undefined, () => undefined);
                inflight.add(tracked);
                void tracked.finally(() => inflight.delete(tracked));
              }
              return call;
            },
            proposal: async id => { await checkActive(); return gateway.proposal(id); },
            bind: (...args) => gateway.bind(...args),
            thread: id => gateway.thread(id),
            bound: id => gateway.bound(id),
            voted: id => gateway.voted(id),
            votes: id => gateway.votes(id),
            rejectVote: (...args) => gateway.rejectVote(...args),
            authorizeVote: (...args) => gateway.authorizeVote(...args),
            authorizeByPolicy: (...args) => gateway.authorizeByPolicy(...args),
            authorizeAutoReview: (...args) => gateway.authorizeAutoReview(...args),
            commit: (...args) => gateway.commit(...args),
            receipt: async id => { await checkActive(); return gateway.receipt(id); },
            reconcile: id => gateway.reconcile(id),
          };
          const projectCfg = this.runtimeOpts.resolveProjectConfig?.(p.projectId);
          const labImage = projectCfg?.labImage ?? this.runtimeOpts.resolveLabImage?.(p.projectId) ?? this.config.labImage;
          const historySync = this.runtimeOpts.historySync ?? this.config.historySync;
          const checkLiveWatch = this.checkLiveWatch;
          const watchHandler = relay && {
            register: async (inputs: WatchSpec[]) => {
              const active = await checkActive();
              const { record, check: turn } = active;
              if (!record) throw Error('ACCESS_DENIED');
              const approvedPlanId = active.currentPlan?.proposalId;
              const limit = runtimeOpts.resolveProjectConfig?.(p.projectId)?.maxWatchTimeoutSeconds ?? 3600;
              if (!inputs.length || inputs.length > 1 && inputs.some(w => !w.barrier ||
                  w.barrier.groupId !== inputs[0].barrier?.groupId || w.barrier.mode !== inputs[0].barrier.mode))
                throw Error('INVALID_WATCH_GROUP');
              const watches = inputs.map((input): CaseWatch => {
                const { timeoutSeconds = 3600, waitSeconds, ...args } = watchSpecSchema.parse(input);
                const seconds = Math.min(timeoutSeconds, limit);
                return { ...args, projectId: args.projectId ?? p.projectId,
                  metadata: { priorSha: args.metadata?.priorSha, owner: p, speakerId: p.speakerId,
                    sessionId, sourceNoteId: active.sourceNoteId, ...(approvedPlanId && { approvedPlanId }) },
                  watchId: randomUUID(), createdAt: new Date().toISOString(),
                  timeoutAt: new Date(Date.now() + seconds * 1000).toISOString() };
              });
              const waitWindowSec = references.size ? 0 : Math.min(15, Math.max(0, ...inputs.map(w => w.waitSeconds ?? 0)));
              const inlineDeadline = Math.min(Date.now() + waitWindowSec * 1000,
                ...watches.map(w => Date.parse(w.timeoutAt)));
              const barrier = watches[0].barrier;
              let pending = watches;
              const terminal: ReturnType<typeof barrierResult>[] = [];
              for (;;) {
                const samples = await Promise.all(pending.map(w => checkLiveWatch?.(w)));
                await checkActive(turn);
                pending = pending.filter((watch, i) => {
                  const live = samples[i];
                  if (!live?.terminal) return true;
                  terminal.push(barrierResult(watch, live.summary));
                  return false;
                });
                if (!pending.length || (barrier?.mode === 'any' && terminal.length)) {
                  return watchResult('ok', '目标已处于终态，无需挂起等待', {
                    data: watches.length === 1 ? samples[0]?.data ?? { summary: samples[0]?.summary }
                      : { barrier, barrierResults: terminal, watchIds: [] },
                  });
                }
                const remaining = inlineDeadline - Date.now();
                if (!checkLiveWatch || references.size || remaining <= 0) break;
                await wait(Math.min(1500, remaining), active.currentSignal);
                await checkActive(turn);
              }
              if (barrier && terminal.length) pending[0] = { ...pending[0],
                metadata: { ...pending[0].metadata, barrierResults: terminal } };
              const data = watches.length === 1 ? { watchId: await relay.registerWatch(record.caseId, pending[0]) }
                : { watchIds: await relay.registerWatches(record.caseId, pending), barrier, barrierResults: terminal };
              return watchResult('ok', '已登记等待，请结束本轮。目标完成或超时后会唤醒原会话。', { data });
            },
            async list() {
              const { record } = await checkActive();
              if (!record) throw Error('ACCESS_DENIED');
              const current = await relay.getCase(record.caseId);
              const data = (current?.watches ?? []).filter(w => !sharedThread || w.metadata?.speakerId === p.speakerId).map(({ watchId, kind, serviceId, repo, projectId,
                targetId, targetSha, createdAt, timeoutAt, barrier }) => ({
                watchId, kind, serviceId, repo, projectId, targetId, targetSha, createdAt, timeoutAt, barrier,
              }));
              return watchResult('ok', `当前会话有 ${data.length} 个活动等待项。`, { data });
            },
            async cancel(watchId: string) {
              const { record, check } = await checkActive();
              if (!record) throw Error('ACCESS_DENIED');
              if (sharedThread) {
                const watch = (await relay.getCase(record.caseId))?.watches.find(w => w.watchId === watchId);
                if (watch?.metadata?.speakerId !== p.speakerId) throw Error('ACCESS_DENIED');
              }
              await checkActive(check);
              const canceled = await relay.cancelWatch(record.caseId, watchId);
              return watchResult(canceled ? 'ok' : 'unavailable',
                canceled ? '已取消等待项。' : '未找到该活动等待项（可能已完成、已取消或不属于当前会话）。',
                { data: { watchId, canceled } });
            },
          };
          let gatewaySocket = this.config.gatewaySocket;
          let gatewayToken = this.config.gatewayToken;
          if (scoped && !gatewaySocket) {
            const socketDir = realpathSync(mkdtempSync(join(tmpdir(), 'detent-gw-')));
            const socketPath = join(socketDir, 'gw.sock');
            const socketServer = await startGatewaySocketServer({
              socketPath,
              gateway: scoped,
              signingKey: randomBytes(32).toString('hex'),
              watch: watchHandler,
              sharedThread,
              proposalControl: {
                setPlanMode: async (_owner, _sid, active) => {
                  const { record } = await checkActive();
                  if (active) await this.setPlanState(key, record, { active: true, pendingPlanId: null });
                },
                list: async () => {
                  const active = await checkActive();
                  const { check } = active;
                  const ids = new Set([...(this.caseProposals.get(key) ?? []), ...active.references.keys()]);
                  const items = [];
                  for (const id of ids) {
                    const proposal = await scoped.proposal(id);
                    if (roomPartition(proposal.owner, sharedThread) !== key || !visible(proposal.level, p.audience) ||
                        proposal.sessionId && proposal.sessionId !== sessionId) continue;
                    const receipt = await scoped.receipt(id);
                    items.push({ proposalId: id, status: canceledProposals.has(id) ? 'canceled' : receipt?.status ?? 'waiting',
                      project: proposal.project, ...(proposal.environment && { environment: proposal.environment }),
                      resourceScope: proposal.resourceScope, ...(receipt && receipt.status !== 'waiting' && { receipt }) });
                  }
                  await checkActive(check);
                  return items;
                },
                isCanceled: id => canceledProposals.has(id),
                cancel: async (_owner, _sid, id) => {
                  const active = await checkActive();
                  if (!active.references.delete(id)) return { ok: false, reason: 'NOT_PENDING_IN_TURN' };
                  canceledProposals.add(id);
                  return { ok: true };
                },
              },
            });
            gatewaySocket = socketServer.socketPath;
            gatewayToken = socketServer.issueSessionToken(p, sessionId);
            closeSocket = async () => {
              socketServer.revokeSessionToken(gatewayToken!);
              await socketServer.close();
              rmSync(socketDir, { recursive: true, force: true });
            };
          }
          const config: LabConfig = {
            ...this.config,
            ...(scoped && { onUserQuestion: async (req, ctx) => {
              const { record, check } = await checkActive();
              const review = req.questions.find(q => q.id === 'plan-review' && typeof q.detail === 'string' && q.detail.trim());
              if (!review?.detail)
                return this.config.onUserQuestion ? this.config.onUserQuestion(req, ctx) : { cancelled: true };
              await this.setPlanState(key, record, { active: true, pendingPlanId: null });
              const heading = review.detail.split('\n').find(line => line.trim().startsWith('#'))
                ?.trim().replace(/^#+\s*/, '').trim().slice(0, 120);
              await checkActive(check);
              const submitted = await scoped.dispatch(p, sessionId, { carrier: 'plan', serviceId: 'plan', plan: review.detail },
                heading ? { summary: heading } : {});
              if (submitted.outcome === 'gated')
                await this.setPlanState(key, record, { active: true, pendingPlanId: submitted.proposal.id });
              return { cancelled: true };
            } }),
            sharedThread,
            sessionId,
            ...(hubSnapshot && { hubSnapshot }),
            ...(gatewaySocket && { gatewaySocket }),
            ...(gatewayToken && { gatewayToken }),
            ...(serviceSummaries && { serviceSummaries }),
            ...(labImage ? { labImage } : {}),
            ...(projectCfg?.labResources && { labResources: projectCfg.labResources }),
            ...(historySync ? { historySync } : {}),
            ...(activeLease ? { activeLease } : {}),
            sessionStore: this.sessionStore,
            runtimeBridge: this.runtimeBridge,
            writerOwner: this.writerOwner,
            ...(leaseStore ? { sessionLeaseStore: leaseStore } : {}),
            ...this.repoAccess(p),
          };
          signal?.throwIfAborted();
          let opening = true;
          const { openLab } = await import('../executor/lab/workspace.ts');
          lab = await openLab(config, p, async () => {
            if (opening) return verify();
            const active = this.rooms.get(key);
            if (!active || active.references !== references) return false;
            const check = active.check;
            return await check() && active.check === check && this.rooms.get(key) === active;
          });
          opening = false;
        } catch (error) {
          await closeSocket?.().catch(() => console.error('GATEWAY_SOCKET_CLOSE_FAILED'));
          throw error;
        } finally { this.opening--; }
        const timer = setTimeout(() => {
          if (!this.queue.has(key)) void this.drop(key).catch(() => console.error('LAB_CLOSE_FAILED'));
        }, lab.expiresAt - Date.now()).unref();
        const opened: Room = { owner: p, sessionId, record, epoch: writerEpoch, revision, lab, check: verify,
          timer, references, closeSocket, inflight: new Set(), settledByJev: new Map() };
        this.rooms.set(key, opened);
        return opened;
      };
      let claimed: Room | undefined;
      try {
        const checkLease = async () => {
          signal?.throwIfAborted();
          if (leaseLost || (leaseStore && lease && !await leaseStore.verify(sessionKey, this.writerOwner, lease.sessionWriterEpoch)))
            throw Error('STALE_SESSION_LEASE');
          signal?.throwIfAborted();
        };
        const room = claimed = await getRoom();
        room.check = async () => !leaseLost && !signal?.aborted && await verify() && !leaseLost && !signal?.aborted;
        room.sourceNoteId = sourceNoteId;
        const instruction = options?.jevInstruction ?? input;
        const planCmd = !options?.continuation ? isPlanCommand(instruction) : undefined;
        const wake = options?.wakePayload;
        const items = wake ? settledProposals(wake) : [];
        for (const item of items) this.trackProposal(key, item.proposalId);
        if (validProposalId(wake?.approvedPlanId)) this.trackProposal(key, wake.approvedPlanId);
        const current = !options?.readOnly && record && relay ? await relay.getCase(record.caseId) : record;
        const stored = current?.budget.planState;
        if (stored) this.cachePlanState(key, stored);
        if (!this.planStates.has(key) && this.config.memoryDir) {
          const { history } = (sharedThread ? threadHistoryPartition : memoryPartition)(this.config.memoryDir, p);
          if (await sessionPlanActive(history, sessionId)) await this.setPlanState(key, record, { active: true });
        }
        const currentState = this.planStates.get(key);
        if (planCmd?.kind === 'on') await this.setPlanState(key, record, { active: true, pendingPlanId: null });
        else if (!options?.continuation && !options?.readOnly && instruction.trim() &&
            !['schedule', 'webhook'].includes(p.channel))
          await this.setPlanState(key, record, currentState?.active
            ? { active: true, pendingPlanId: null } : { active: false });

        // Wakeups identify records. Only sealed requests, receipts and human votes can supply authority.
        const resolvePlan = (id: string) => this.resolveApprovedPlan(id, key, sharedThread, p, sessionId);
        let unlock: string | undefined;
        if (!options?.readOnly && !['schedule', 'webhook'].includes(p.channel)) {
          if (options?.continuation) {
            let approved: ApprovedPlan | undefined;
            for (const item of wake?.source === 'gateway' ? items : []) {
              if (currentState?.active !== true || currentState.pendingPlanId !== undefined &&
                  currentState.pendingPlanId !== item.proposalId) continue;
              if (item.rejection && await this.roomPlan(item.proposalId, key, sharedThread, p, sessionId)) {
                await this.setPlanState(key, record, { active: true, pendingPlanId: null });
                approved = undefined;
                break;
              }
              if (item.receipt?.status === 'confirmed' && item.receipt.proposalId === item.proposalId)
                approved ??= await resolvePlan(item.proposalId);
            }
            unlock = approved?.proposalId;
            // An explicit inactive state without an approval supersedes older watch metadata.
            const state = this.planStates.get(key);
            const priorWatchPlan = wake?.source === 'watch' ? wake.approvedPlanId : undefined;
            const planId = state ? state.approvedPlanId : priorWatchPlan;
            const staleWatch = wake?.approvedPlanId && planId !== wake.approvedPlanId;
            if (!approved && planId && !staleWatch && !state?.active) approved = await resolvePlan(planId);
            const prior = this.lastHumanInstructions.get(key);
            const sameSpeaker = prior?.speakerId === p.speakerId ? prior : undefined;
            if (approved) {
              if (!unlock && !state)
                await this.setPlanState(key, record, { active: false, approvedPlanId: approved.proposalId });
              room.currentPlan = approved;
              room.currentInput = { speakerId: p.speakerId, instruction: approved.plan, priorContext: sameSpeaker?.instruction };
            } else if (!planId && !staleWatch) room.currentInput = sameSpeaker;
          } else if (instruction.trim()) {
            room.currentInput = { speakerId: p.speakerId, instruction, priorContext: options?.jevContext };
            this.lastHumanInstructions.set(key, room.currentInput);
            if (this.lastHumanInstructions.size > 256)
              this.lastHumanInstructions.delete(this.lastHumanInstructions.keys().next().value!);
          }
        }
        room.currentSignal = signal;
        room.readOnly = options?.readOnly === true;
        room.onMutation = options?.onMutation;
        room.references.clear();
        signal?.throwIfAborted();
        room.currentRejectedDigests = !options?.readOnly ? current?.budget.rejectedDigests : undefined;
        const commitments = await this.collectCommitments(key, p, sharedThread, sessionId, current);
        signal?.throwIfAborted();
        if (unlock) {
          const off = await room.lab.run('/plan off', [], undefined, activeLease, signal);
          if (off.finishReason !== 'completed') throw Error('INCOMPLETE_TURN');
          await checkLease();
          await this.setPlanState(key, record, { active: false, approvedPlanId: unlock });
        }
        room.accepting = true;
        const response = await room.lab.run(input, commitments, undefined, activeLease, signal);
        await Promise.allSettled(room.inflight);
        room.accepting = false;
        room.currentInput = undefined;
        room.currentPlan = undefined;
        room.currentSignal = undefined;
        await checkLease();
        if (planCmd?.kind === 'off' && response.finishReason === 'completed')
          await this.setPlanState(key, record, { active: false });
        const planRef = [...room.references.values()].find(result => result.proposal.carrier === 'plan');
        const output = room.lab.clean(answer(response, planRef?.proposal.id));
        for (const [id, result] of room.references) {
          signal?.throwIfAborted();
          this.trackProposal(key, id);
          onProposal?.(id, result);
        }
        room.references.clear();
        room.settledByJev.clear();
        return output;
      } catch (error) {
        const room = claimed;
        if (!room) throw error;
        room.accepting = false;
        await Promise.allSettled(room.inflight);
        room.currentInput = undefined;
        room.currentPlan = undefined;
        room.currentSignal = undefined;
        await this.drop(key).catch(() => console.error('LAB_CLOSE_FAILED'));
        // Let the channel recover receipt persistence even if the Lab stopped during dispatch.
        for (const [id, result] of room.settledByJev) room.references.set(id, result);
        for (const [id, result] of room.references) {
          if (result.receipt && result.receipt.status !== 'waiting') onProposal?.(id, result);
        }
        signal?.throwIfAborted();
        if (Date.now() >= room.lab.expiresAt) throw Error('LAB_EXPIRED');
        throw error;
      } finally {
        try {
          if (claimed && this.rooms.get(key) === claimed) {
            claimed.accepting = false;
            claimed.currentInput = claimed.currentPlan = claimed.currentSignal = undefined;
            claimed.record = claimed.onMutation = claimed.currentRejectedDigests = undefined;
            claimed.sourceNoteId = claimed.readOnly = undefined;
            claimed.check = verify;
            if (Date.now() >= claimed.lab.expiresAt ||
                claimed.revision !== (this.runtimeOpts.currentHub?.() ?? this.config.hubSnapshot)?.revision)
              await this.drop(key);
          }
        } finally {
          clearInterval(renewTimer);
          if (leaseStore && lease) {
            await leaseStore.release(sessionKey, this.writerOwner, lease.sessionWriterEpoch).catch(err =>
              console.warn('SESSION_LEASE_RELEASE_FAILED', sessionKey.slice(0, 12), err instanceof Error ? err.message : 'UNKNOWN'));
          }
        }
      }
    });
    this.queue.set(key, task.then(() => undefined, () => undefined));
    const queued = this.queue.get(key);
    try { return await task; }
    finally { if (queued === this.queue.get(key)) this.queue.delete(key); }
  }

  private async drop(key: string) {
    const room = this.rooms.get(key);
    if (!room) return;
    this.rooms.delete(key);
    clearTimeout(room.timer);
    await Promise.allSettled([room.lab.close(), room.closeSocket?.()]);
  }

  async close() {
    await Promise.all(this.queue.values());
    this.lastHumanInstructions.clear();
    this.planStates.clear();
    await Promise.all([...this.rooms.keys()].map(key => this.drop(key)));
  }
}

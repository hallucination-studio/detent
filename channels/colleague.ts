import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { barrierResult, type CaseRecord, type CaseWatch, type RelayStore } from '../executor/relay/store.ts';
import type { SessionWriterLeaseStore } from '../executor/relay/control-plane.ts';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import type { ArtifactProxy, LabConfig, LabHistorySync, openLab } from '../executor/lab/workspace.ts';
import { startGatewaySocketServer } from '../executor/gateway/socket-server.ts';
import { maxClassification, visible, watchSpecSchema, type GatewayService, type HubSnapshot, type Partition,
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

export function answer(result: RunResult) {
  const outcome = outcomeFromRunResult(result);
  if (outcome.kind === 'waiting') return outcome.body;
  if (outcome.kind === 'completed') return outcome.body;
  if (outcome.kind === 'blocked' && outcome.reason === 'NO_ANSWER') throw Error('NO_ANSWER');
  throw Error('INCOMPLETE_TURN');
}

export interface ColleagueRuntimeOptions {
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
  sharedExperienceDir?: string;
  sharedExperienceAllowedScopes?: readonly string[];
  resolveLabImage?: (projectId: number | string) => string | undefined;
  resolveCommitments?: (p: Partition, record?: CaseRecord) => Promise<readonly string[]> | readonly string[];
  canAccessRepo?: LabConfig['canAccessRepo'];
  resolveRepoRemote?: LabConfig['resolveRepoRemote'];
}

type Lab = Awaited<ReturnType<typeof openLab>>;
type Check = () => Promise<boolean>;
interface Room {
  owner: Partition;
  epoch: number;
  revision?: string;
  sourceNoteId?: number;
  readOnly?: boolean;
  yieldedOnWatch?: boolean;
  lab: Lab;
  check: Check;
  timer: NodeJS.Timeout;
  references: Map<string, Extract<GatewayDispatchResult, { outcome: 'gated' }>>;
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

  private trackProposal(key: string, proposalId: string) {
    const existing = (this.caseProposals.get(key) ?? []).filter(id => id !== proposalId);
    existing.push(proposalId);
    if (existing.length > MAX_TRACKED_PROPOSALS) existing.splice(0, existing.length - MAX_TRACKED_PROPOSALS);
    this.caseProposals.set(key, existing);
  }

  private async collectCommitments(key: string, p: Partition, record?: CaseRecord): Promise<string[]> {
    const items: string[] = [];
    if (this.runtimeOpts.resolveCommitments) {
      const resolved = await Promise.resolve(this.runtimeOpts.resolveCommitments(p, record)).catch(() => []);
      for (const entry of resolved) if (entry.trim()) items.push(entry);
    }
    const proposalIds = new Set(this.caseProposals.get(key));
    if (this.gateway) for (const id of proposalIds) {
      const proposal = await this.gateway.proposal(id);
      if (partition(proposal.owner) !== partition(p) || !visible(proposal.level, p.audience)) continue;
      const receipt = await this.gateway.receipt(id);
      items.push(id + ' ' + (receipt?.status ?? 'waiting'));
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

  async ask(p: Partition, input: string, verify: Check, onProposal?: (id: string, result: Extract<GatewayDispatchResult, { outcome: 'gated' }>) => void, sourceNoteId?: number,
    options?: { signal?: AbortSignal; sharedThreadSessions?: boolean; readOnly?: boolean }) {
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
      const leaseStore = this.runtimeOpts.sessionLeases;
      const lease = leaseStore ? await this.acquireWriter(leaseStore, sessionKey, record, signal) : undefined;
      const writerEpoch = lease?.sessionWriterEpoch ?? record?.sessionWriterEpoch ?? 1;
      const activeLease: ActiveSessionLease | undefined = lease
        ? { sessionKey, writerOwner: this.writerOwner, epoch: lease.sessionWriterEpoch }
        : undefined;
      let leaseLost = false;
      const renewTimer = leaseStore && lease && typeof leaseStore.renew === 'function'
        ? setInterval(() => {
          void leaseStore.renew(sessionKey, this.writerOwner, lease.sessionWriterEpoch, this.writerLeaseMs).catch(err => {
            leaseLost = true;
            console.warn('SESSION_LEASE_RENEW_FAILED', sessionKey.slice(0, 12), err instanceof Error ? err.message : 'UNKNOWN');
          });
        }, this.leaseRenewIntervalMs).unref()
        : undefined;
      try {
        signal?.throwIfAborted();
        let room = this.rooms.get(key);
        const revision = this.runtimeOpts.currentHub?.()?.revision;
        if (room && (room.owner.speakerId !== p.speakerId || room.revision !== revision ||
            sharedThread && lease && room.epoch + 1 !== writerEpoch || Date.now() >= room.lab.expiresAt)) {
          await this.drop(key);
          room = undefined;
        }
        if (!room) {
          const limit = this.runtimeOpts.maxConcurrentLabs ?? 16;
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
          let lab: Lab;
          let closeSocket: (() => Promise<void>) | undefined;
          let artifactProxy: ArtifactProxy | undefined;
          const references: Room['references'] = new Map();
          try {
            if (idle) await this.drop(idle);
            signal?.throwIfAborted();
            const sessionId = record?.sessionId ?? 'session-' + sessionKey.slice(0, 32);
            const checkActive = async () => {
              const active = this.rooms.get(key);
              if (!active || active.references !== references || active.owner.speakerId !== p.speakerId ||
                  !await active.check() || this.rooms.get(key) !== active) throw Error('ACCESS_DENIED');
              return active;
            };
            const { onDispatchReceipt } = this.runtimeOpts;
            const gateway = this.gateway;
            const serviceSummaries = gateway ? await gateway.listServices(p) : undefined;
            const scoped: GatewayService | undefined = gateway && {
              hubInfo: () => gateway.hubInfo(),
              async listServices() { await checkActive(); return gateway.listServices(p); },
              async sessionReadMark() { await checkActive(); return gateway.sessionReadMark(sessionId); },
              async dispatch(_owner, _session, request, meta) {
                const active = await checkActive();
                const isReadCall = request.carrier === 'http' && (request.method === 'GET' || request.method === 'HEAD') ||
                  request.carrier === 'git' && request.action === 'api_get' ||
                  request.carrier === 'sql' ||
                  (request.carrier === 'ssh' || request.carrier === 'cli') && request.readOnly === true;
                if (active.readOnly && !isReadCall) {
                  return { outcome: 'denied', tier: 'DENY', reason: 'READ_ONLY_REVIEW' };
                }
                const result = await gateway.dispatch(p, sessionId, request, meta);
                if (result.outcome === 'executed' && maxClassification(result.taintLevel, 'internal') !== 'internal') {
                  artifactProxy?.lockToInternalOrCache();
                }
                if (result.outcome === 'gated') {
                  if (partition(result.proposal.owner) !== partition(p)) throw Error('OWNER_CHANGED');
                  // A stopped Lab turn must not lose a receipt already returned by the gateway.
                  if (result.receipt && result.receipt.status !== 'waiting')
                    await onDispatchReceipt?.(result.proposal, result.receipt, active.sourceNoteId);
                  references.set(result.proposal.id, result);
                }
                return result;
              },
              proposal: id => gateway.proposal(id),
              bind: (...args) => gateway.bind(...args),
              thread: id => gateway.thread(id),
              bound: id => gateway.bound(id),
              voted: id => gateway.voted(id),
              votes: id => gateway.votes(id),
              authorizeVote: (...args) => gateway.authorizeVote(...args),
              authorizeByPolicy: (...args) => gateway.authorizeByPolicy(...args),
              commit: (...args) => gateway.commit(...args),
              receipt: id => gateway.receipt(id),
              reconcile: id => gateway.reconcile(id),
            };
            const { canAccessRepo } = this.runtimeOpts;
            const projectCfg = this.runtimeOpts.resolveProjectConfig?.(p.projectId);
            const labImage = projectCfg?.labImage ?? this.runtimeOpts.resolveLabImage?.(p.projectId) ?? this.config.labImage;
            const sharedExperienceDir = this.runtimeOpts.sharedExperienceDir ?? this.config.sharedExperienceDir;
            const sharedExperienceAllowedScopes = this.runtimeOpts.sharedExperienceAllowedScopes ?? this.config.sharedExperienceAllowedScopes;
            const historySync = this.runtimeOpts.historySync ?? this.config.historySync;
            const checkLiveWatch = this.checkLiveWatch;
            const watchHandler = relay && record ? {
              async register(inputs: WatchSpec[]) {
                const active = await checkActive();
                const limit = projectCfg?.maxWatchTimeoutSeconds ?? 3600;
                if (!inputs.length || inputs.length > 1 && inputs.some(w => !w.barrier ||
                    w.barrier.groupId !== inputs[0].barrier?.groupId || w.barrier.mode !== inputs[0].barrier.mode))
                  throw Error('INVALID_WATCH_GROUP');
                const watches = inputs.map((input): CaseWatch => {
                  const { timeoutSeconds = 3600, ...args } = watchSpecSchema.parse(input);
                  const seconds = Math.min(timeoutSeconds, limit);
                  return { ...args, projectId: args.projectId ?? p.projectId,
                    metadata: { priorSha: args.metadata?.priorSha, owner: p, speakerId: p.speakerId,
                      sessionId, sourceNoteId: active.sourceNoteId },
                    watchId: randomUUID(), createdAt: new Date().toISOString(),
                    timeoutAt: new Date(Date.now() + seconds * 1000).toISOString() };
                });
                const samples = await Promise.all(watches.map(w => checkLiveWatch?.(w)));
                await checkActive();
                const barrier = watches[0].barrier;
                const terminal = samples.flatMap((live, i) => live?.terminal ? [barrierResult(watches[i], live.summary)] : []);
                const pending = watches.filter((_, i) => !samples[i]?.terminal);
                if (!pending.length || (barrier?.mode === 'any' && terminal.length)) {
                  return watchResult('ok', '目标已处于终态，无需挂起等待', {
                    data: watches.length === 1 ? samples[0]?.data ?? { summary: samples[0]?.summary }
                      : { barrier, barrierResults: terminal, watchIds: [] },
                  });
                }
                if (barrier && terminal.length) pending[0] = { ...pending[0],
                  metadata: { ...pending[0].metadata, barrierResults: terminal } };
                const data = watches.length === 1 ? { watchId: await relay.registerWatch(record.caseId, pending[0]) }
                  : { watchIds: await relay.registerWatches(record.caseId, pending), barrier, barrierResults: terminal };
                active.yieldedOnWatch = true;
                return watchResult('ok', '已登记等待，请结束本轮。目标完成或超时后会唤醒原会话。', { data });
              },
              async list() {
                await checkActive();
                const current = await relay.getCase(record.caseId);
                const data = (current?.watches ?? []).filter(w => !sharedThread || w.metadata?.speakerId === p.speakerId).map(({ watchId, kind, serviceId, repo, projectId,
                  targetId, targetSha, createdAt, timeoutAt, barrier }) => ({
                  watchId, kind, serviceId, repo, projectId, targetId, targetSha, createdAt, timeoutAt, barrier,
                }));
                return watchResult('ok', `当前会话有 ${data.length} 个活动等待项。`, { data });
              },
              async cancel(watchId: string) {
                await checkActive();
                if (sharedThread) {
                  const watch = (await relay.getCase(record.caseId))?.watches.find(w => w.watchId === watchId);
                  if (watch?.metadata?.speakerId !== p.speakerId) throw Error('ACCESS_DENIED');
                }
                const canceled = await relay.cancelWatch(record.caseId, watchId);
                return watchResult(canceled ? 'ok' : 'unavailable',
                  canceled ? '已取消等待项。' : '未找到该活动等待项（可能已完成、已取消或不属于当前会话）。',
                  { data: { watchId, canceled } });
              },
            } : undefined;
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
              });
              gatewaySocket = socketServer.socketPath;
              gatewayToken = socketServer.issueSessionToken(p, sessionId);
              closeSocket = async () => {
                socketServer.revokeSessionToken(gatewayToken!);
                await socketServer.close();
                rmSync(socketDir, { recursive: true, force: true });
              };
            }
            const hubSnapshot: HubSnapshot | undefined = this.runtimeOpts.currentHub?.() ?? this.config.hubSnapshot;
            const config: LabConfig = {
              ...this.config,
              sharedThread,
              sessionId,
              ...(hubSnapshot && { hubSnapshot }),
              ...(gatewaySocket && { gatewaySocket }),
              ...(gatewayToken && { gatewayToken }),
              ...(serviceSummaries && { serviceSummaries }),
              onArtifactProxyCreated: proxy => {
                artifactProxy = proxy;
                this.config.onArtifactProxyCreated?.(proxy);
              },
              ...(labImage ? { labImage } : {}),
              ...(projectCfg?.labResources && { labResources: projectCfg.labResources }),
              ...(sharedExperienceDir ? { sharedExperienceDir } : {}),
              ...(sharedExperienceAllowedScopes !== undefined ? { sharedExperienceAllowedScopes } : {}),
              ...(historySync ? { historySync } : {}),
              ...(activeLease ? { activeLease } : {}),
              sessionStore: this.sessionStore,
              runtimeBridge: this.runtimeBridge,
              writerOwner: this.writerOwner,
              ...(leaseStore ? { sessionLeaseStore: leaseStore } : {}),
              ...(canAccessRepo && { canAccessRepo: async (repo, speakerId, audience) => {
                if (speakerId !== p.speakerId || audience !== p.audience ||
                    (p.channel === 'webhook' || p.channel === 'schedule') && repo.project !== p.projectId) return false;
                return canAccessRepo(repo, speakerId, audience);
              } }),
              ...(this.runtimeOpts.resolveRepoRemote ? { resolveRepoRemote: this.runtimeOpts.resolveRepoRemote } : {}),
            };
            signal?.throwIfAborted();
            let opening = true;
            const { openLab } = await import('../executor/lab/workspace.ts');
            lab = await openLab(config, p, async () => {
              if (opening) return verify();
              const active = this.rooms.get(key);
              return !!active && active.references === references && active.owner.speakerId === p.speakerId &&
                await active.check() && this.rooms.get(key) === active;
            });
            opening = false;
          } catch (error) {
            await closeSocket?.().catch(() => console.error('GATEWAY_SOCKET_CLOSE_FAILED'));
            throw error;
          } finally { this.opening--; }
          const timer = setTimeout(() => void this.drop(key).catch(() => console.error('LAB_CLOSE_FAILED')),
            lab.expiresAt - Date.now()).unref();
          room = { owner: p, epoch: writerEpoch, revision, lab, check: verify, timer, references, closeSocket };
          this.rooms.set(key, room);
        }
        room.epoch = writerEpoch;
        room.check = async () => !leaseLost && !signal?.aborted && await verify();
        room.sourceNoteId = sourceNoteId;
        room.readOnly = options?.readOnly === true;
        room.references.clear();
        try {
          signal?.throwIfAborted();
          const commitments = await this.collectCommitments(key, p, record);
          signal?.throwIfAborted();
          const response = await room.lab.run(input, commitments, undefined, activeLease, signal);
          signal?.throwIfAborted();
          if (leaseLost || (leaseStore && lease && !await leaseStore.verify(sessionKey, this.writerOwner, lease.sessionWriterEpoch))) {
            throw Error('STALE_SESSION_LEASE');
          }
          signal?.throwIfAborted();
          const output = room.lab.clean(answer(response));
          for (const [id, result] of room.references) {
            signal?.throwIfAborted();
            this.trackProposal(key, id);
            onProposal?.(id, result);
          }
          if (room.yieldedOnWatch) await this.drop(key);
          return output;
        } catch (error) {
          await this.drop(key).catch(() => console.error('LAB_CLOSE_FAILED'));
          signal?.throwIfAborted();
          if (Date.now() >= room.lab.expiresAt) throw Error('LAB_EXPIRED');
          throw error;
        }
      } finally {
        clearInterval(renewTimer);
        if (leaseStore && lease) {
          await leaseStore.release(sessionKey, this.writerOwner, lease.sessionWriterEpoch).catch(err =>
            console.warn('SESSION_LEASE_RELEASE_FAILED', sessionKey.slice(0, 12), err instanceof Error ? err.message : 'UNKNOWN'));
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
    await Promise.all([...this.rooms.keys()].map(key => this.drop(key)));
  }
}

import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { barrierResult, type CaseRecord, type CaseWatch, type RelayStore } from '../executor/relay/store.ts';
import type { SessionWriterLeaseStore } from '../executor/relay/control-plane.ts';
import { latestDeliveryEvents, type DeliveryStore } from '../executor/relay/delivery-store.ts';
import { observation, redactSecretsOnly, visible } from '../executor/connectors/types.ts';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { openLab, syncRepoMirror, syncRepoRefs, type HubRepository, type InvocationContext, type LabConfig } from '../executor/index.ts';
import type { LabHistorySync } from '../executor/lab/workspace.ts';
import type { WatchInput } from '../executor/observe.ts';
import { computeSessionKey, computeThreadSessionKey, outcomeFromRunResult, RuntimeBridge, SessionStore,
  type ActiveSessionLease } from '../runtime/src/index.ts';
import type { Classification } from '../gitlab/src/index.ts';
import { proposals, safeVerifiedOutput } from '../executor/proposals.ts';
import type { ExecutorService } from '../executor/service.ts';

export interface Partition {
  channel: string;
  permissionDomain: string;
  projectId: number | string;
  topic: string;
  threadScope: string;
  speakerId: string;
  audience: Classification;
  internal: boolean;
}

function sharesThread(p: Partition, enabled?: boolean) {
  return enabled === true && !['schedule', 'webhook', 'policy'].includes(p.channel);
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
  deliveryStore?: DeliveryStore;
  currentHub?: () => HubRepository | undefined;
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
  invocation: InvocationContext;
  sourceNoteId?: number;
  yieldedOnWatch?: boolean;
  lab: Lab;
  check: Check;
  timer: NodeJS.Timeout;
  references: Set<string>;
}

const MAX_TRACKED_CHANGES = 16;

async function wait(ms: number, signal?: AbortSignal) {
  try { await delay(ms, undefined, { signal }); }
  finally { signal?.throwIfAborted(); }
}

export class Colleague {
  private rooms = new Map<string, Room>();
  private opening = 0;
  private queue = new Map<string, Promise<unknown>>();
  private caseChanges = new Map<string, string[]>();
  private readonly writerOwner: string;
  private readonly writerLeaseMs: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly sessionStore: SessionStore;
  private readonly runtimeBridge: RuntimeBridge;

  constructor(
    private readonly config: LabConfig,
    readonly executor?: ExecutorService,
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

  private trackChange(key: string, changeId: string) {
    const existing = (this.caseChanges.get(key) ?? []).filter(id => id !== changeId);
    existing.push(changeId);
    if (existing.length > MAX_TRACKED_CHANGES) existing.splice(0, existing.length - MAX_TRACKED_CHANGES);
    this.caseChanges.set(key, existing);
  }

  private async collectCommitments(key: string, p: Partition, record?: CaseRecord): Promise<string[]> {
    const items: string[] = [];
    if (this.runtimeOpts.resolveCommitments) {
      const resolved = await Promise.resolve(this.runtimeOpts.resolveCommitments(p, record)).catch(() => []);
      for (const entry of resolved) if (entry.trim()) items.push(entry);
    }
    const changeIds = new Set(this.caseChanges.get(key));
    if (record && this.runtimeOpts.deliveryStore) {
      const saved = await this.runtimeOpts.deliveryStore.getDelivery(record.caseId).catch(() => {
        console.warn('DELIVERY_READ_FAILED');
        return undefined;
      });
      if (saved && saved.delivery.permissionDomain === p.permissionDomain) {
        const { goalSummary, acceptanceCriteria } = saved.delivery;
        if (goalSummary) items.push('goalSummary=' + JSON.stringify(redactSecretsOnly(goalSummary)));
        if (acceptanceCriteria?.length) items.push('acceptanceCriteria=' +
          JSON.stringify(acceptanceCriteria.map(value => redactSecretsOnly(value))));
        for (const id of saved.delivery.changeIds) changeIds.add(id);
        const latest = latestDeliveryEvents(saved.events);
        const layers = (['engineering', 'execution', 'runtime', 'business'] as const).map(layer => {
          const event = latest[layer];
          return event ? `${layer}=${event.status} (${event.source}, ${event.observedAt})` : `${layer}=gap`;
        });
        items.push(`delivery stage=${saved.delivery.stage}, ${layers.join(', ')}`);
      }
    }
    if (this.executor && changeIds.size) {
      for (const id of changeIds) {
        try {
          const c = await this.executor.change(id);
          if (partition(c.owner) !== partition(p) || c.level && !visible(c.level, p.audience)) continue;
          const status = await this.executor.status(id);
          const applied = status.receipt?.appliedCount;
          const output = status.execution === 'waiting' ? undefined : safeVerifiedOutput(status, 512);
          items.push(
            `change ${c.id} (${c.operation}): execution=${status.execution}, delivery=${status.delivery}` +
            (applied !== undefined ? `, applied=${applied}/${c.units}` : '') +
            (status.outputDigest ? ', outputDigest=' + status.outputDigest : '') +
            (output !== undefined ? ', verifiedOutput=' + JSON.stringify(output) : ''),
          );
        } catch {
          items.push('change status unavailable');
        }
      }
    }
    if (record?.watches.length) {
      for (const w of record.watches.slice(0, 8)) {
        items.push(`watch ${w.watchId} (${w.kind}:${w.adapterId ?? w.targetId}): timeoutAt=${w.timeoutAt}`);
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

  async ask(p: Partition, input: string, verify: Check, onChange?: (id: string) => void, sourceNoteId?: number,
    options?: { signal?: AbortSignal; sharedThreadSessions?: boolean }) {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const sharedThread = sharesThread(p, options?.sharedThreadSessions ?? this.runtimeOpts.sharedThreadSessions);
    const key = roomPartition(p, sharedThread);
    const task = (this.queue.get(key) ?? Promise.resolve()).then(async () => {
      signal?.throwIfAborted();
      if (!await verify()) throw Error('ACCESS_DENIED');
      const relay = this.relay;
      const record = await relay?.ensureCase({ ...caseIdentity(p, { sharedThread }), sessionId: 'session-' + randomUUID().replaceAll('-', ''),
        budget: { maxRepairCommits: 4 } });
      const delivery = this.runtimeOpts.deliveryStore;
      if (relay && record && delivery) await delivery.ensureDelivery(record.caseId, {
        permissionDomain: p.permissionDomain, goalSummary: redactSecretsOnly(input).slice(0, 240),
      }).catch(() => console.warn('DELIVERY_ENSURE_FAILED'));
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
        const git = this.config.sources?.git;
        const revision = this.runtimeOpts.currentHub?.()?.revision;
        if (room && (room.invocation.principal.speakerId !== p.speakerId ||
            sharedThread && lease && room.invocation.authorityRevision + 1 !== writerEpoch ||
            Date.now() >= room.lab.expiresAt ||
            git && room.lab.revision && (revision ?? syncRepoMirror(git.repo, git)) !== room.lab.revision)) {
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
          const references = new Set<string>();
          const invocation: InvocationContext = {
            principal: {
              channel: p.channel,
              permissionDomain: p.permissionDomain,
              speakerId: p.speakerId,
              authenticated: true,
              currentAuthValid: true,
              executionRole: 'colleague',
            },
            origin: {
              channel: p.channel,
              projectId: p.projectId,
              topic: p.topic,
              threadScope: p.threadScope,
              internal: p.internal,
            },
            authorityRevision: writerEpoch,
            executionRole: 'colleague',
            epoch: 1,
          };
          try {
            if (idle) await this.drop(idle);
            signal?.throwIfAborted();
            const tools = this.executor && await proposals(this.executor, p, async id => {
              references.add(id);
              this.trackChange(key, id);
              if (record) await this.runtimeOpts.deliveryStore?.linkChange(record.caseId, p.permissionDomain, id)
                .catch(() => console.warn('DELIVERY_LINK_FAILED'));
            });
            const projectCfg = this.runtimeOpts.resolveProjectConfig?.(p.projectId);
            const labImage = projectCfg?.labImage ?? this.runtimeOpts.resolveLabImage?.(p.projectId) ?? this.config.labImage;
            const sharedExperienceDir = this.runtimeOpts.sharedExperienceDir ?? this.config.sharedExperienceDir;
            const sharedExperienceAllowedScopes = this.runtimeOpts.sharedExperienceAllowedScopes ?? this.config.sharedExperienceAllowedScopes;
            const historySync = this.runtimeOpts.historySync ?? this.config.historySync;
            if (git && revision && git.remoteUrl) {
              try { syncRepoRefs(git.repo, { remoteUrl: git.remoteUrl, readToken: git.readToken }); }
              catch { console.warn('HUB_REFS_REFRESH_FAILED'); }
            }
            const config: LabConfig = {
              ...this.config,
              sharedThread,
              ...(sharedThread && { sessionId: record?.sessionId ?? 'session-' + sessionKey.slice(0, 32) }),
              ...(git && revision && { sources: { ...this.config.sources, git: { ...git, ref: revision, remoteUrl: undefined } } }),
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
              ...(this.runtimeOpts.canAccessRepo ? { canAccessRepo: this.runtimeOpts.canAccessRepo } : {}),
              ...(this.runtimeOpts.resolveRepoRemote ? { resolveRepoRemote: this.runtimeOpts.resolveRepoRemote } : {}),
            };
            if (relay && record) {
              if (config.memoryDir) config.sessionId = record.sessionId;
              const activeRoom = async () => {
                const active = this.rooms.get(key);
                if (!active || active.references !== references || active.invocation.principal.speakerId !== p.speakerId ||
                    !await active.check() || this.rooms.get(key) !== active) throw Error('ACCESS_DENIED');
                return active;
              };
              if (delivery) config.deliveryTools = {
                updatePlan: async input => {
                  await activeRoom();
                  const { goalSummary, acceptanceCriteria, stage } = await delivery.updatePlan(record.caseId, p.permissionDomain, input);
                  return observation('observe', 'delivery', 'ok', '已更新交付目标和验收条件。', {
                    data: { goalSummary, acceptanceCriteria, stage },
                  });
                },
                recordEvidence: async event => {
                  await activeRoom();
                  const now = Date.now();
                  const at = event.observedAt ? Date.parse(event.observedAt) : now;
                  if (!Number.isFinite(at)) throw Error('INVALID_FIELD');
                  const observedAt = new Date(Math.min(at, now + 5000)).toISOString();
                  await delivery.recordEvidence(record.caseId, { ...event, permissionDomain: p.permissionDomain, observedAt });
                  return observation('observe', 'delivery', 'ok', '已记录本次观测。', {
                    data: { layer: event.layer, status: event.status, observedAt },
                  });
                },
                getDelivery: async () => {
                  await activeRoom();
                  const result = await delivery.getDelivery(record.caseId);
                  if (!result) return observation('observe', 'delivery', 'unavailable', '尚无交付记录。');
                  const { permissionDomain, goalSummary, acceptanceCriteria, stage, changeIds } = result.delivery;
                  if (permissionDomain !== p.permissionDomain) throw Error('ACCESS_DENIED');
                  return observation('observe', 'delivery', 'ok', '各层最近一次观测，未记录的层仍未知。', {
                    data: { goalSummary, acceptanceCriteria, stage, changeIds, latest: latestDeliveryEvents(result.events) },
                  });
                },
              };
              const register = async (inputs: WatchInput[]) => {
                const active = await activeRoom();
                const { origin, authorityRevision, principal } = active.invocation;
                const limit = this.runtimeOpts.resolveProjectConfig?.(origin.projectId)?.maxWatchTimeoutSeconds ?? 3600;
                const watches = inputs.map(({ timeoutSeconds = 3600, ...args }): CaseWatch => {
                  if (args.kind === 'adapter' && (!args.adapterId?.trim() ||
                      args.projectId !== undefined && String(args.projectId) !== String(origin.projectId) && !args.resourceKey))
                    throw Error('OUT_OF_SCOPE');
                  const seconds = Math.min(timeoutSeconds, limit, 86400);
                  return { ...args, projectId: args.projectId ?? origin.projectId,
                    metadata: { audience: p.audience, callerProject: origin.projectId, speakerId: principal.speakerId,
                      authorityRevision, sessionId: record.sessionId, sourceNoteId: active.sourceNoteId },
                    watchId: randomUUID(), createdAt: new Date().toISOString(),
                    timeoutAt: new Date(Date.now() + seconds * 1000).toISOString() };
                });
                const samples = await Promise.all(watches.map(w => this.checkLiveWatch?.(w)));
                await activeRoom();
                const barrier = watches[0].barrier;
                const terminal = samples.flatMap((live, i) => live?.terminal ? [barrierResult(watches[i], live.summary)] : []);
                const pending = watches.filter((_, i) => !samples[i]?.terminal);
                if (!pending.length || (barrier?.mode === 'any' && terminal.length)) {
                  return observation('observe', 'watch', 'ok', '目标已处于终态，无需挂起等待', {
                    data: watches.length === 1 ? samples[0]?.data ?? { summary: samples[0]?.summary }
                      : { barrier, barrierResults: terminal, watchIds: [] },
                  });
                }
                if (barrier && terminal.length) pending[0] = { ...pending[0],
                  metadata: { ...pending[0].metadata, barrierResults: terminal } };
                const data = watches.length === 1 ? { watchId: await relay.registerWatch(record.caseId, pending[0]) }
                  : { watchIds: await relay.registerWatches(record.caseId, pending), barrier, barrierResults: terminal };
                active.yieldedOnWatch = true;
                return observation('observe', 'watch', 'ok', '已登记等待，请结束本轮。目标完成或超时后会唤醒原会话。', { data });
              };
              config.watchTools = {
                registerWatch: args => register([args]),
                registerWatches: register,
                listWatches: async () => {
                  await activeRoom();
                  const current = await relay.getCase(record.caseId);
                  const data = (current?.watches ?? []).map(({ watchId, kind, adapterId, resourceKey, binding, projectId,
                    targetId, targetSha, createdAt, timeoutAt, barrier }) => ({
                    watchId, kind, adapterId, resourceKey, binding, projectId, targetId, targetSha, createdAt, timeoutAt, barrier,
                  }));
                  return observation('observe', 'watch', 'ok', `当前会话有 ${data.length} 个活动等待项。`, { data });
                },
                cancelWatch: async ({ watchId }) => {
                  await activeRoom();
                  if (sharedThread) {
                    const watch = (await relay.getCase(record.caseId))?.watches.find(w => w.watchId === watchId);
                    if (watch?.metadata?.speakerId !== p.speakerId) throw Error('ACCESS_DENIED');
                  }
                  const canceled = await relay.cancelWatch(record.caseId, watchId);
                  return observation('observe', 'watch', canceled ? 'ok' : 'unavailable',
                    canceled ? '已取消等待项。' : '未找到该活动等待项（可能已完成、已取消或不属于当前会话）。',
                    { data: { watchId, canceled } });
                },
              };
            }
            signal?.throwIfAborted();
            let opening = true;
            lab = await openLab(config, p, async () => {
              if (opening) return verify();
              const active = this.rooms.get(key);
              return !!active && active.references === references && active.invocation.principal.speakerId === p.speakerId &&
                await active.check() && this.rooms.get(key) === active;
            }, tools);
            opening = false;
          } finally { this.opening--; }
          const timer = setTimeout(() => void this.drop(key).catch(() => console.error('LAB_CLOSE_FAILED')),
            lab.expiresAt - Date.now()).unref();
          room = { invocation, lab, check: verify, timer, references };
          this.rooms.set(key, room);
        }
        // Always refresh per-turn InvocationContext rather than keeping the opening speaker frozen in closures.
        room.invocation = {
          principal: {
            channel: p.channel,
            permissionDomain: p.permissionDomain,
            speakerId: p.speakerId,
            authenticated: true,
            currentAuthValid: true,
            executionRole: 'colleague',
          },
          origin: {
            channel: p.channel,
            projectId: p.projectId,
            topic: p.topic,
            threadScope: p.threadScope,
            internal: p.internal,
          },
          authorityRevision: writerEpoch,
          executionRole: 'colleague',
          epoch: room.invocation.epoch + 1,
        };
        room.check = verify;
        room.sourceNoteId = sourceNoteId;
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
          if (onChange) for (const id of room.references) {
            signal?.throwIfAborted();
            onChange(id);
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
    await room.lab.close();
  }

  async close() {
    await Promise.all(this.queue.values());
    await Promise.all([...this.rooms.keys()].map(key => this.drop(key)));
  }
}

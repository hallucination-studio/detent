import { randomUUID } from 'node:crypto';
import type { CaseWatch, RelayStore } from '../executor/relay/store.ts';
import type { SessionWriterLeaseStore } from '../executor/relay/control-plane.ts';
import { observation } from '../executor/connectors/types.ts';
import type { RunResult } from '@deepseek-ai/dsh-sdk-client';
import { openLab, syncRepoMirror, type InvocationContext, type LabConfig } from '../executor/index.ts';
import { computeSessionKey, outcomeFromRunResult, RuntimeBridge, SessionStore } from '../runtime/src/index.ts';
import type { Classification } from '../gitlab/src/index.ts';
import { proposals } from '../executor/proposals.ts';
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

export function partition(p: Partition) {
  return JSON.stringify([p.channel, p.permissionDomain, p.projectId, p.topic, p.threadScope, p.speakerId, p.audience, p.internal]);
}

export function answer(result: RunResult) {
  const outcome = outcomeFromRunResult(result);
  if (outcome.kind === 'waiting') return outcome.body;
  if (outcome.kind === 'completed') return outcome.body;
  if (outcome.kind === 'blocked' && outcome.reason === 'NO_ANSWER') throw Error('NO_ANSWER');
  throw Error('INCOMPLETE_TURN');
}

export interface ColleagueRuntimeOptions {
  sessionLeases?: SessionWriterLeaseStore;
  writerOwner?: string;
  writerLeaseMs?: number;
  sessionStore?: SessionStore;
  runtimeBridge?: RuntimeBridge;
  resolveLabImage?: (projectId: number | string) => string | undefined;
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

export class Colleague {
  private rooms = new Map<string, Room>();
  private opening = 0;
  private queue = new Map<string, Promise<unknown>>();
  private readonly writerOwner: string;
  private readonly writerLeaseMs: number;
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
    this.sessionStore = runtimeOpts.sessionStore ?? config.sessionStore ?? new SessionStore(runtimeOpts.sessionLeases ?? config.sessionLeaseStore);
    this.runtimeBridge = runtimeOpts.runtimeBridge ?? config.runtimeBridge ?? new RuntimeBridge(this.writerOwner);
  }

  async ask(p: Partition, input: string, verify: Check, onChange?: (id: string) => void, sourceNoteId?: number) {
    const key = partition(p);
    const task = (this.queue.get(key) ?? Promise.resolve()).then(async () => {
      if (!await verify()) throw Error('ACCESS_DENIED');
      const relay = this.relay;
      const record = await relay?.ensureCase({ originChannel: p.channel, originProjectId: String(p.projectId),
        originTopic: p.topic, threadScope: p.threadScope, permissionDomain: p.permissionDomain, speakerId: p.speakerId,
        audience: p.audience, internal: p.internal, sessionId: 'session-' + randomUUID().replaceAll('-', ''),
        budget: { maxRepairCommits: 4 } });
      const sessionKey = computeSessionKey(p);
      const leaseStore = this.runtimeOpts.sessionLeases;
      const lease = leaseStore
        ? await leaseStore.acquire(
          sessionKey,
          this.writerOwner,
          this.writerLeaseMs,
          undefined,
          record ? { sessionId: record.sessionId, caseId: record.caseId } : undefined,
        )
        : undefined;
      const writerEpoch = lease?.sessionWriterEpoch ?? record?.sessionWriterEpoch ?? 1;
      try {
        let room = this.rooms.get(key);
        const git = this.config.sources?.git;
        if (room && (Date.now() >= room.lab.expiresAt ||
            git && room.lab.revision && syncRepoMirror(git.repo, git) !== room.lab.revision)) {
          await this.drop(key);
          room = undefined;
        }
        if (!room) {
          const full = this.rooms.size + this.opening >= 16;
          const idle = full && [...this.rooms.keys()].find(k => !this.queue.has(k));
          if (full && !idle) throw Error('LAB_LIMIT');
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
            const tools = this.executor && await proposals(this.executor, p, id => references.add(id));
            const labImage = this.runtimeOpts.resolveLabImage?.(p.projectId) ?? this.config.labImage;
            const config: LabConfig = {
              ...this.config,
              ...(labImage ? { labImage } : {}),
              sessionStore: this.sessionStore,
              runtimeBridge: this.runtimeBridge,
              writerOwner: this.writerOwner,
              ...(leaseStore ? { sessionLeaseStore: leaseStore } : {}),
              ...(this.runtimeOpts.canAccessRepo ? { canAccessRepo: this.runtimeOpts.canAccessRepo } : {}),
              ...(this.runtimeOpts.resolveRepoRemote ? { resolveRepoRemote: this.runtimeOpts.resolveRepoRemote } : {}),
            };
            if (relay && record) {
              if (config.memoryDir) config.sessionId = record.sessionId;
              config.watchTools = { registerWatch: async ({ timeoutSeconds = 3600, ...args }) => {
                const active = this.rooms.get(key);
                if (!active) throw Error('ACCESS_DENIED');
                const origin = active.invocation.origin;
                if (args.kind === 'adapter' && (!args.adapterId?.trim() ||
                    args.projectId !== undefined && String(args.projectId) !== String(origin.projectId) && !args.resourceKey))
                  throw Error('OUT_OF_SCOPE');
                const watch: CaseWatch = { ...args, projectId: args.projectId ?? origin.projectId,
                  metadata: { audience: p.audience, callerProject: origin.projectId, speakerId: active.invocation.principal.speakerId,
                    authorityRevision: active.invocation.authorityRevision, sessionId: record.sessionId, sourceNoteId: active.sourceNoteId },
                  watchId: randomUUID(), createdAt: new Date().toISOString(),
                  timeoutAt: new Date(Date.now() + timeoutSeconds * 1000).toISOString() };
                const live = await this.checkLiveWatch?.(watch);
                if (live?.terminal) return observation('observe', 'watch', 'ok', '目标已处于终态，无需挂起等待',
                  { data: live.data ?? { summary: live.summary } });
                if (!this.rooms.get(key) || !await active.check()) throw Error('ACCESS_DENIED');
                await relay.registerWatch(record.caseId, watch);
                active.yieldedOnWatch = true;
                return observation('observe', 'watch', 'ok', '已登记等待，请结束本轮。目标完成或超时后会唤醒原会话。');
              } };
            }
            lab = await openLab(config, p, () => (this.rooms.get(key)?.check ?? verify)(), tools);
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
          const response = await room.lab.run(input);
          if (leaseStore && lease && !await leaseStore.verify(sessionKey, this.writerOwner, lease.sessionWriterEpoch)) {
            throw Error('STALE_SESSION_LEASE');
          }
          const output = room.lab.clean(answer(response));
          if (onChange) for (const id of room.references) onChange(id);
          if (room.yieldedOnWatch) await this.drop(key);
          return output;
        } catch (error) {
          await this.drop(key);
          throw error;
        }
      } finally {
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

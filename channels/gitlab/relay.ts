import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { digest } from '../../executor/seal.ts';
import { classification, visible } from '../../executor/connectors/types.ts';
import type { CaseRecord, CaseWatch, ClaimedWakeup, RelayStore } from '../../executor/relay/store.ts';
import type { HubProjectSpec } from '../../executor/hub.ts';
import type { PreparedChange } from '../../executor/change.ts';
import type { ExecutorService } from '../../executor/service.ts';
import { redactOutbound, type Classification, type GitLabClient } from '../../gitlab/src/index.ts';
import type { Partition } from '../colleague.ts';
import type { PipelineEvent, PushEvent } from './events.ts';

export interface RelayOptions {
  relay?: RelayStore;
  traceLevel?: Classification;
  currentProjects?: () => HubProjectSpec[];
  checkLiveWatch?: (watch: CaseWatch) => Promise<{ terminal: boolean; summary: string; data?: unknown }>;
  onPipelineEvent?: (event: PipelineEvent) => Promise<string | void> | string | void;
  onPushEvent?: (event: PushEvent) => unknown;
  onPromotionHalted?: (info: { projectId: number; sha: string; outcome: string; sourceBranch?: string; targetBranch?: string; detail?: string }) => Promise<void> | void;
  onScheduledWakeup?: (info: { caseRecord: CaseRecord; wakeup: ClaimedWakeup }) => Promise<void> | void;
}
// Follow a confirmed Bot branch into the next pipeline, even if CI finishes before registration.
export async function trackBranch(relay: RelayStore | undefined, executor: ExecutorService, c: PreparedChange,
  sourceNoteId?: number, currentProjects?: RelayOptions['currentProjects']) {
  if (!relay || c.owner.channel !== 'gitlab' || c.owner.internal && !sourceNoteId) return;
  const { owner } = c;
  const p = (await executor.available(owner)).find(r => r.policy.operation === c.operation)?.policy;
  if (!p?.callerProjects || (p.action.kind !== 'git' &&
      (p.action.kind !== 'adapter' || p.action.adapterId !== 'gitlab.append-commit'))) return;
  type Branch = { sourceBranch?: string; sourceSha?: string; createBranch?: string };
  const data = c.payload as Branch & { candidate?: Branch; payload?: Branch };
  const payload = data.payload ?? data.candidate ?? data;
  const targetId = payload.createBranch ?? payload.sourceBranch;
  if (!targetId) return;
  const project = currentProjects?.().find(spec => spec.id === p.resourceScope);
  const repo = project && Object.entries(project.repositories).find(([role]) => p.operation === project.id + '.' + role + '.propose_mr');
  const projectId = Number(p.action.kind === 'adapter' ? p.action.resourceSlots.projectId ?? p.project : repo?.[1].projectId ?? p.project);
  if (!Number.isSafeInteger(projectId) || projectId < 1) return;
  const record = await relay.ensureCase({ permissionDomain: owner.permissionDomain, originChannel: owner.channel,
    originProjectId: String(owner.projectId), originTopic: owner.topic, threadScope: owner.threadScope,
    speakerId: owner.speakerId, audience: owner.audience, internal: owner.internal,
    sessionId: 'session-' + randomUUID().replaceAll('-', ''), budget: { maxRepairCommits: 4 } });
  if (record.status === 'BLOCKED' || record.watches.some(w => w.kind === 'adapter' && w.adapterId === 'gitlab.pipeline' &&
      w.targetId === targetId && Number(w.projectId) === projectId)) return;
  const now = Date.now();
  await relay.registerWatch(record.caseId, { watchId: digest([c.effectId, targetId]), projectId, kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab',
    targetId, createdAt: new Date(now).toISOString(), timeoutAt: new Date(now + 3600000).toISOString(),
    metadata: { sourceNoteId, priorSha: payload.sourceSha } });
}

type Resume = (room: Partition, input: string, key: string, verify: () => Promise<boolean>,
  sourceNoteId?: number, halt?: boolean, repair?: PipelineEvent) => Promise<void>;
const terminal = ['success', 'failed', 'canceled'];
function failureFingerprint(pipeline: PipelineEvent, cause: unknown) {
  const text = typeof cause === 'string' ? cause.trim() : '';
  const hasTrace = text.length > 0 && !text.includes('未取得日志，根因未知');
  const normalized = hasTrace
    ? text.replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?\b/g, '<ts>')
      .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|sec|seconds|min|minutes)\b/gi, '<dur>')
      .replace(/\s+/g, ' ').trim()
    : 'no-trace:' + pipeline.object_attributes.sha;
  return digest([pipeline.project.id, pipeline.object_attributes.ref, normalized]);
}
function normalizePipelineEvent(data: unknown, fallbackProjectId?: number | string): PipelineEvent | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const raw = data as Record<string, unknown>;
  if (raw.object_kind === 'pipeline' && raw.project && raw.object_attributes) {
    return raw as PipelineEvent;
  }
  const id = Number(raw.id);
  const sha = typeof raw.sha === 'string' ? raw.sha : undefined;
  const ref = typeof raw.ref === 'string' ? raw.ref : undefined;
  const status = typeof raw.status === 'string' ? raw.status : undefined;
  const projectId = Number(fallbackProjectId ?? raw.project_id);
  if (!Number.isSafeInteger(id) || id < 1 || !sha || !ref || !status || !Number.isSafeInteger(projectId) || projectId < 1) {
    return undefined;
  }
  return { object_kind: 'pipeline', project: { id: projectId }, object_attributes: { id, sha, ref, status } };
}
export function relayEvents(options: RelayOptions & { client: GitLabClient; permissionDomain: string; secret: string },
  allowed: (project: number) => boolean, resume: Resume) {
  const { relay, client, checkLiveWatch } = options;
  const worker = randomUUID();

  async function admit(wake: ClaimedWakeup) {
    const c = await relay!.getCase(wake.caseId);
    if (!c || c.permissionDomain !== options.permissionDomain || (c.originChannel !== 'schedule' && !allowed(Number(c.originProjectId)))) {
      throw Error('OUT_OF_SCOPE');
    }
    const { payload } = wake;
    const pipeline = payload.pipeline as PipelineEvent | undefined;
    if (pipeline && !allowed(pipeline.project.id)) throw Error('OUT_OF_SCOPE');
    if (c.originChannel === 'policy') {
      if (pipeline?.object_attributes.status === 'success' && payload.push)
        await options.onPushEvent?.(payload.push as PushEvent);
      else {
        const push = payload.push as PushEvent | undefined;
        const outcome = pipeline?.object_attributes.status === 'failed' ? 'red'
          : pipeline?.object_attributes.status === 'canceled' ? 'canceled' : 'timeout';
        const sha = pipeline?.object_attributes.sha ?? push?.after ?? c.originTopic.replace(/^push\//, '');
        const detail = typeof payload.cause === 'string' ? payload.cause : undefined;
        console.warn('项目', c.originProjectId, '已停止自动晋级。流水线失败、取消或超时。');
        if (options.onPromotionHalted && /^[a-f0-9]{40,64}$/.test(sha)) {
          await Promise.resolve(options.onPromotionHalted({
            projectId: Number(c.originProjectId),
            sha,
            outcome,
            sourceBranch: pipeline?.object_attributes.ref ?? push?.ref?.replace(/^refs\/heads\//, ''),
            detail,
          })).catch(err => console.warn('PROMOTION_REPORT_FAILED', err instanceof Error ? err.message : 'UNKNOWN'));
        }
      }
      return;
    }
    if (c.originChannel === 'schedule') {
      if (!options.onScheduledWakeup) throw Error('SCHEDULE_HANDLER_MISSING');
      await relay!.markWakeupAdmitted(wake.wakeupId, worker, wake.generation);
      await options.onScheduledWakeup({ caseRecord: c, wakeup: wake });
      return;
    }
    if (c.originChannel !== 'gitlab') throw Error('WRONG_CHANNEL');
    const [kind, iid] = c.originTopic.split('/');
    const topic = { kind: z.enum(['mr', 'issue']).parse(kind), iid: z.int().positive().parse(Number(iid)) };
    const room: Partition = { channel: 'gitlab', permissionDomain: c.permissionDomain, audience: classification.parse(c.audience),
      projectId: Number(c.originProjectId), topic: c.originTopic, threadScope: c.threadScope,
      speakerId: c.speakerId, internal: c.internal };
    const discussionId = c.threadScope === 'timeline' ? undefined : c.threadScope.split('/')[1];
    const sourceNoteId = z.int().positive().optional().parse(payload.sourceNoteId);
    const verify = async () => {
      const project = Number(room.projectId), speakerId = Number(room.speakerId);
      if (!allowed(project) || !await client.checkSpeakerAccess(project, speakerId, room.internal ? 30 : 20)) return false;
      const a = await client.resolveWriteAudience(project, topic, { internal: room.internal, discussionId, sourceNoteId, speakerId });
      return a.verified && a.level === room.audience;
    };
    if (!await verify()) throw Error('ACCESS_DENIED');
    const summary = redactOutbound(String(payload.summary), [options.secret], true);
    await relay!.markWakeupAdmitted(wake.wakeupId, worker, wake.generation);
    let halt = false, reason = '已达到自动修复上限';
    if (pipeline?.object_attributes.status === 'failed') {
      const fingerprint = failureFingerprint(pipeline, payload.cause);
      const result = await relay!.recordRepairAttempt(c.caseId, fingerprint, undefined, wake);
      halt = !result.allowed;
      if (!result.allowed && result.reason === 'REPEATED_FAILURE_FINGERPRINT') reason = '相同失败已多次出现';
      if (!result.allowed && result.reason === 'REPAIR_TIMEOUT') reason = '已超过自动修复时限';
    }
    const input = halt ? reason + '，停止提交。' + summary +
      (payload.cause ? ' 请根据失败作业检查根因。' : ' 暂无可验证的失败日志，根因未知。') : summary;
    await resume(room, input, wake.dshMessageId, verify, sourceNoteId, halt,
      pipeline?.object_attributes.status === 'failed' ? pipeline : undefined);
  }

  async function drain() {
    if (!relay) return;
    const permanent = new Set(['OUT_OF_SCOPE', 'WRONG_CHANNEL', 'ACCESS_DENIED']);
    const seen = new Set<string>();
    for (;;) {
      const wake = await relay.claimNextWakeup(worker, 16 * 60_000);
      if (!wake) return;
      if (seen.has(wake.wakeupId)) return;
      seen.add(wake.wakeupId);
      const { wakeupId, generation } = wake;
      try {
        await admit(wake);
        await relay.settleWakeup(wakeupId, worker, generation);
      } catch (err) {
        const code = err instanceof Error ? err.message : 'WAKEUP_FAILED';
        console.warn('WAKEUP_ADMIT_FAILED', wakeupId, code);
        if (permanent.has(code)) {
          try {
            await relay.markWakeupAdmitted(wakeupId, worker, generation);
            await relay.settleWakeup(wakeupId, worker, generation);
          } catch (settleErr) {
            console.warn('WAKEUP_SETTLE_FAILED', wakeupId, settleErr instanceof Error ? settleErr.message : 'UNKNOWN');
          }
          continue;
        }
        // Transient error: continue draining other ready wakeups instead of wedging the queue.
        continue;
      }
    }
  }

  async function match(c: CaseRecord, w: CaseWatch, summary: string, pipeline?: PipelineEvent, cause?: string,
    alsoMatched?: string[]) {
    const dedupKey = digest([c.caseId, w.watchId, w.createdAt]);
    await relay!.satisfyWatch(c.caseId, w.watchId, { dedupKey, kind: 'WATCH_MATCH',
      payload: { summary, pipeline, cause, sourceNoteId: w.metadata?.sourceNoteId, push: w.metadata?.push } }, alsoMatched);
  }

  async function pipeline(event: PipelineEvent) {
    const { id, sha, status, ref } = event.object_attributes;
    if (!terminal.includes(status)) return;
    const project = event.project.id;
    const detail = await options.onPipelineEvent?.(event);
    if (!relay) return;
    const cause = detail ? redactOutbound(detail.slice(-2000), [options.secret], true) : undefined;
    const summary = 'GitLab 项目 ' + project + ' 流水线 ' + id + ' 的状态为 ' + status + '。';
    const hits = new Map<string, CaseRecord>();
    for (const target of [String(id), ref, sha]) {
      for (const c of await relay.findCasesByWatch({ kind: 'adapter', adapterId: 'gitlab.pipeline',
        targetId: target, projectId: project, sha })) hits.set(c.caseId, c);
    }
    for (const c of hits.values()) {
      if (c.permissionDomain !== options.permissionDomain) continue;
      // A branch watch and an explicit ID/SHA watch for one run consume one repair turn together.
      const [w, ...others] = c.watches.filter(w => w.kind === 'adapter' && w.adapterId === 'gitlab.pipeline' &&
        (!w.binding || w.binding === 'gitlab') && Number(w.projectId) === project &&
        w.metadata?.priorSha !== sha && (w.targetSha ? w.targetSha === sha : [String(id), ref, sha].includes(w.targetId)));
      if (!w) continue;
      const safe = !options.traceLevel || visible(options.traceLevel, classification.parse(c.audience)) ? cause : undefined;
      await match(c, w, summary + (safe ?? ''), event, safe, others.map(item => item.watchId));
    }
    await drain();
  }

  async function poll() {
    if (!relay) return;
    if (typeof relay.expireOverdueWatches === 'function') {
      await relay.expireOverdueWatches(0).catch(err =>
        console.warn('WATCH_EXPIRE_FAILED', err instanceof Error ? err.message : 'UNKNOWN'));
    }
    if (typeof relay.enqueueOverdueWatchWakeups === 'function') {
      await relay.enqueueOverdueWatchWakeups().catch(err =>
        console.warn('OVERDUE_WATCH_ENQUEUE_FAILED', err instanceof Error ? err.message : 'UNKNOWN'));
    }
    await drain();
    for (const c of await relay.watchingCases()) for (const w of c.watches) {
      if (c.permissionDomain !== options.permissionDomain || w.projectId && (!w.binding || w.binding === 'gitlab') && !allowed(Number(w.projectId))) continue;
      const due = Date.parse(w.timeoutAt) <= Date.now();
      const live = await checkLiveWatch?.(w).catch(() => undefined);
      if (!live?.terminal && !due) continue;
      const normalized = live?.terminal && w.kind === 'adapter' && w.adapterId === 'gitlab.pipeline'
        ? normalizePipelineEvent(live.data, w.projectId)
        : undefined;
      if (normalized) {
        if (!w.resourceKey) {
          await pipeline(normalized);
        } else {
          // Preserve failure trace extraction even when the watch originated from a hub read adapter (`resourceKey`).
          const detail = await options.onPipelineEvent?.(normalized);
          const cause = detail ? redactOutbound(detail.slice(-2000), [options.secret], true) : undefined;
          const safe = !options.traceLevel || visible(options.traceLevel, classification.parse(c.audience)) ? cause : undefined;
          const summary = 'GitLab 项目 ' + normalized.project.id + ' 流水线 ' + normalized.object_attributes.id +
            ' 的状态为 ' + normalized.object_attributes.status + '。' + (safe ?? '');
          await match(c, w, summary, normalized, safe);
        }
      } else {
        await match(c, w, live?.terminal ? live.summary : w.kind === 'timer' ? '约定的复查时间已到。' : '等待超时，结果仍未知。');
      }
    }
    await drain();
  }
  return { pipeline, poll };
}

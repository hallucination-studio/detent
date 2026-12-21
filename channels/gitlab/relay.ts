import { z } from 'zod';
import { digest } from '../../executor/seal.ts';
import { classification, visible } from '../../executor/connectors/types.ts';
import type { CaseRecord, CaseWatch, ClaimedWakeup, RelayStore } from '../../executor/relay/store.ts';
import type { HubProjectSpec } from '../../executor/hub.ts';
import { redactOutbound, type Classification, type GitLabClient } from '../../gitlab/src/index.ts';
import type { Partition } from '../colleague.ts';
import type { UnattendedWakeLimiter } from '../engine.ts';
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
  onWebhookWakeup?: (info: { caseRecord: CaseRecord; wakeup: ClaimedWakeup }) => Promise<void> | void;
}

type Resume = (room: Partition, input: string, key: string, verify: () => Promise<boolean>,
  sourceNoteId?: number, halt?: boolean) => Promise<void>;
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

export function relayEvents(
  options: RelayOptions & { client: GitLabClient; permissionDomain: string; secret: string; limiter?: UnattendedWakeLimiter },
  allowed: (project: number) => boolean,
  resume: Resume,
  drainWakeups: () => Promise<number>,
) {
  const { relay, client } = options;

  async function handleWakeup(c: CaseRecord, wake: ClaimedWakeup, admit: () => Promise<void>) {
    if (c.permissionDomain !== options.permissionDomain || (c.originChannel !== 'schedule' && c.originChannel !== 'webhook' && !allowed(Number(c.originProjectId)))) {
      throw Error('OUT_OF_SCOPE');
    }
    const { payload } = wake;
    const pipeline = payload.pipeline as PipelineEvent | undefined;
    if (pipeline && !allowed(pipeline.project.id)) throw Error('OUT_OF_SCOPE');
    if (c.originChannel === 'policy') {
      // Fix missing markWakeupAdmitted on policy branch before handling/forwarding.
      await admit();
      if (pipeline?.object_attributes.status === 'success' && payload.push) {
        await options.onPushEvent?.(payload.push as PushEvent);
      } else {
        const push = payload.push as PushEvent | undefined;
        const outcome = pipeline?.object_attributes.status === 'failed' ? 'red'
          : pipeline?.object_attributes.status === 'canceled' ? 'canceled' : 'timeout';
        const sha = pipeline?.object_attributes.sha ?? push?.after ?? c.originTopic.replace(/^push\//, '');
        const detail = typeof payload.cause === 'string' ? payload.cause : undefined;
        console.warn('项目', c.originProjectId, '策略唤醒已记录，未自动执行。');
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
      await admit();
      await options.onScheduledWakeup({ caseRecord: c, wakeup: wake });
      return;
    }
    if (c.originChannel === 'webhook') {
      if (!options.onWebhookWakeup) throw Error('WEBHOOK_HANDLER_MISSING');
      await admit();
      await options.onWebhookWakeup({ caseRecord: c, wakeup: wake });
      return;
    }
    if (c.originChannel !== 'gitlab') throw Error('WRONG_CHANNEL');
    const [kind, iid] = c.originTopic.split('/');
    const topic = { kind: z.enum(['mr', 'issue']).parse(kind), iid: z.int().positive().parse(Number(iid)) };
    const room: Partition = {
      channel: 'gitlab',
      permissionDomain: c.permissionDomain,
      audience: classification.parse(c.audience),
      projectId: Number(c.originProjectId),
      topic: c.originTopic,
      threadScope: c.threadScope,
      speakerId: c.speakerId,
      internal: c.internal,
    };
    const discussionId = c.threadScope === 'timeline' ? undefined : c.threadScope.split('/')[1];
    const sourceNoteId = z.int().positive().optional().parse(payload.sourceNoteId);
    const verify = async () => {
      const project = Number(room.projectId), speakerId = Number(room.speakerId);
      if (!allowed(project) || !await client.checkSpeakerAccess(project, speakerId, room.internal ? 30 : 20)) return false;
      const a = await client.resolveWriteAudience(project, topic, { internal: room.internal, discussionId, sourceNoteId, speakerId });
      return a.verified && a.level === room.audience;
    };
    if (!await verify()) throw Error('ACCESS_DENIED');
    const rawSummary = typeof payload.summary === 'string' && payload.summary.trim()
      ? payload.summary : '收到异步唤醒事件，请核对当前等待状态。';
    const summary = redactOutbound(rawSummary, [options.secret], true);
    await admit();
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
    await resume(room, input, wake.dshMessageId, verify, sourceNoteId, halt);
  }

  function canPollWatch(c: CaseRecord, w: CaseWatch): boolean {
    if (c.permissionDomain !== options.permissionDomain) return false;
    if (w.projectId && (!w.binding || w.binding === 'gitlab') && !allowed(Number(w.projectId))) return false;
    return true;
  }

  async function formatWatchMatch(
    c: CaseRecord,
    w: CaseWatch,
    live: { terminal: boolean; summary: string; data?: unknown } | undefined,
    due: boolean,
  ): Promise<{ summary: string; payload?: Record<string, unknown> }> {
    const normalized = live?.terminal && w.kind === 'adapter'
      ? normalizePipelineEvent(live.data, w.projectId)
      : undefined;
    if (normalized) {
      const detail = await options.onPipelineEvent?.(normalized);
      const cause = detail ? redactOutbound(detail.slice(-2000), [options.secret], true) : undefined;
      const safe = !options.traceLevel || visible(options.traceLevel, classification.parse(c.audience)) ? cause : undefined;
      const summary = 'GitLab 项目 ' + normalized.project.id + ' 流水线 ' + normalized.object_attributes.id +
        ' 的状态为 ' + normalized.object_attributes.status + '。' + (safe ?? '');
      return {
        summary,
        payload: { pipeline: normalized, cause: safe, push: w.metadata?.push },
      };
    }
    return {
      summary: live?.terminal ? live.summary : due && w.kind === 'timer' ? '约定的复查时间已到。' : '等待超时，结果仍未知。',
      payload: live?.data !== undefined ? { data: live.data, push: w.metadata?.push } : { push: w.metadata?.push },
    };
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
      for (const c of await relay.findCasesByWatch({
        kind: 'adapter',
        binding: 'gitlab',
        targetId: target,
        projectId: project,
        sha,
      })) hits.set(c.caseId, c);
    }
    for (const c of hits.values()) {
      if (c.permissionDomain !== options.permissionDomain) continue;
      // Match open watches on this project/binding regardless of adapterId so workflows aren't hardcoded.
      const [w, ...others] = c.watches.filter(w =>
        w.kind === 'adapter' &&
        (!w.binding || w.binding === 'gitlab') &&
        Number(w.projectId) === project &&
        w.metadata?.priorSha !== sha &&
        (w.targetSha ? w.targetSha === sha : [String(id), ref, sha].includes(w.targetId)));
      if (!w) continue;
      const safe = !options.traceLevel || visible(options.traceLevel, classification.parse(c.audience)) ? cause : undefined;
      const dedupKey = digest([c.caseId, w.watchId, w.createdAt]);
      await relay.satisfyWatch(c.caseId, w.watchId, {
        dedupKey,
        kind: 'WATCH_MATCH',
        payload: { summary: summary + (safe ?? ''), pipeline: event, cause: safe, sourceNoteId: w.metadata?.sourceNoteId, push: w.metadata?.push },
      }, others.map(item => item.watchId));
    }
    await drainWakeups();
  }

  return { pipeline, handleWakeup, canPollWatch, formatWatchMatch };
}

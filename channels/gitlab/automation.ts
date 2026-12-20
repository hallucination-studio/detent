import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { bounds, isPermittedServiceOrigin, redactOutbound, responseBytes } from '../../executor/connectors/types.ts';
import { allowsPath, commit, isValidRepoPath, refName } from '../../executor/connectors/git.ts';
import { readTail } from '../../executor/exchange/http.ts';
import type { HubProjectSpec } from '../../executor/hub.ts';
import type { CaseWatch, RelayStore } from '../../executor/relay/store.ts';
import type { ExecutorService } from '../../executor/service.ts';
import { digest } from '../../executor/seal.ts';
import type { DeliveryOutbox } from '../../executor/relay/control-plane.ts';
import type { GitLabClient } from '../../gitlab/src/index.ts';
import type { Partition } from '../colleague.ts';
import type { PipelineEvent, PushEvent } from './events.ts';

const PROMOTION_FAILURE_REASONS: Record<string, string> = {
  red: '流水线或必需作业未通过',
  conflict: '存在冲突或无法唯一核实合并请求',
  advanced: '合并时目标分支已前移，请复核合并结果',
  stale: '分支或授权已变化',
  unverified: '未能核实合并范围、门禁或策略委托',
  unknown: '结果未知，请先查证，勿重发',
  canceled: '流水线已取消，停止自动晋级',
  timeout: '等待流水线超时，停止自动晋级',
};

function formatPromotionFailure(outcome: string): string {
  return Object.hasOwn(PROMOTION_FAILURE_REASONS, outcome)
    ? PROMOTION_FAILURE_REASONS[outcome]
    : '执行未确认完成（' + outcome + '）';
}

export async function reportPromotionOutcome(
  client: Pick<GitLabClient, 'createNote' | 'createCommitComment'>,
  info: { projectId: number; sha: string; outcome: string; mrIid?: number; sourceBranch?: string; targetBranch?: string; detail?: string },
  opts: { outbox?: DeliveryOutbox; baseUrl?: string; readToken?: string; send?: typeof fetch } = {},
): Promise<void> {
  const reason = formatPromotionFailure(info.outcome);
  const label = info.sourceBranch && info.targetBranch ? `${info.sourceBranch} → ${info.targetBranch}` : '自动晋级';
  const body = `**${label} 已停止自动晋级**\n\n原因：${reason}（提交 \`${info.sha.slice(0, 12)}\`）${info.detail ? '\n\n' + info.detail : ''}`;
  let mrIid = info.mrIid;
  if (!mrIid && opts.baseUrl && opts.readToken && info.sourceBranch && info.targetBranch) {
    try {
      const qs = `state=opened&source_branch=${encodeURIComponent(info.sourceBranch)}&target_branch=${encodeURIComponent(info.targetBranch)}`;
      const res = await gitlabGet(opts.baseUrl, opts.readToken, `/${info.projectId}/merge_requests?${qs}`, opts.send);
      const list = z.array(z.object({ iid: z.int().positive(), sha: z.string().optional() })).parse(await json(res));
      const exact = list.filter(m => !m.sha || m.sha === info.sha);
      if (exact.length === 1) mrIid = exact[0].iid;
    } catch (err) {
      console.warn('PROMOTION_MR_LOOKUP_FAILED', info.projectId, err instanceof Error ? err.message : 'UNKNOWN');
    }
  }
  const dedupKey = digest(['promotion-report', info.projectId, info.sha, info.outcome, mrIid ?? 'commit']);
  if (opts.outbox) {
    const queued = await opts.outbox.enqueue({
      dedupKey,
      channel: 'gitlab',
      destination: mrIid ? `project/${info.projectId}/mr/${mrIid}` : `project/${info.projectId}/commit/${info.sha}`,
      kind: 'notice',
      payload: { projectId: info.projectId, sha: info.sha, mrIid, body },
    });
    if (!queued.inserted) return;
    // Also attempt immediate delivery in the caller path; background outbox worker retries if transient error occurs.
    return;
  }
  if (mrIid) {
    await client.createNote(info.projectId, { kind: 'mr', iid: mrIid }, body, false);
  } else {
    await client.createCommitComment(info.projectId, info.sha, body);
  }
}

async function gitlabGet(baseUrl: string, readToken: string, path: string, send = fetch) {
  if (!isPermittedServiceOrigin(baseUrl) || !readToken.trim()) throw Error('INVALID_GITLAB_SOURCE');
  const root = baseUrl.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4/projects';
  const res = await send(root + path, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { 'PRIVATE-TOKEN': readToken } });
  if (res.ok && res.status !== 202) return res;
  await res.body?.cancel();
  throw Error('GITLAB_READ_FAILED');
}

const row = z.record(z.string(), z.unknown());
async function json(res: Response) { return JSON.parse((await responseBytes(res, 8 << 20)).toString()); }

export function automation(config: {
  baseUrl: string; readToken: string; botId: number; permissionDomain: string; currentProjects: () => HubProjectSpec[];
  executor?: ExecutorService; relay?: RelayStore; send?: typeof fetch;
  evaluateAdapterWatch?: (watch: CaseWatch) => Promise<{ terminal: boolean; summary: string; data?: unknown }>;
}) {
  const { executor, relay, baseUrl, readToken, send } = config;
  const get = (path: string) => gitlabGet(baseUrl, readToken, path, send);
  const reader = {
    async json(path: string) { return row.parse(await json(await get(path))); },
    async pages(path: string, firstOnly = false) {
      const rows: z.infer<typeof row>[] = [];
      for (let page = 1; page <= 10; page++) {
        const res = await get(path + (path.includes('?') ? '&' : '?') + 'per_page=100&page=' + page);
        const batch = z.array(row).max(100).parse(await json(res));
        rows.push(...batch);
        const next = res.headers.get('x-next-page');
        if (firstOnly || next === '' || next === null && batch.length < 100 && !res.headers.get('link')?.includes('rel="next"')) return rows;
        if (next && next !== String(page + 1)) throw Error('PAGINATION_GAP');
      }
      throw Error('PAGINATION_LIMIT');
    },
  };
  const pid = z.int().positive();
  const limits = bounds.parse({});
  async function checkLiveWatch(w: CaseWatch) {
    const pending = { terminal: false, summary: '尚未核实终态' };
    if (w.kind === 'timer') return { terminal: Date.parse(w.timeoutAt) <= Date.now(), summary: '约定的复查时间已到。' };
    if (config.evaluateAdapterWatch && (w.resourceKey || !['gitlab.mr', 'gitlab.pipeline'].includes(w.adapterId ?? '')))
      return config.evaluateAdapterWatch(w);
    if (w.binding && w.binding !== 'gitlab' || w.adapterId !== 'gitlab.mr' && w.adapterId !== 'gitlab.pipeline') return pending;
    const project = pid.parse(Number(w.projectId));
    const base = '/' + project;
    const numeric = /^\d+$/.test(w.targetId);
    if (w.adapterId === 'gitlab.mr') {
      const mr = await reader.json(base + '/merge_requests/' + pid.parse(Number(w.targetId)));
      if (w.targetSha && mr?.sha !== w.targetSha) return pending;
      return { terminal: mr?.state === 'merged' || mr?.state === 'closed', summary: 'GitLab MR 状态为 ' + mr?.state };
    }
    const row = numeric ? await reader.json(base + '/pipelines/' + pid.parse(Number(w.targetId))) :
      (await reader.pages(base + '/pipelines?ref=' + encodeURIComponent(refName.parse(w.targetId)) +
        (w.targetSha ? '&sha=' + commit.parse(w.targetSha) : ''), true))[0];
    if (!row || w.metadata?.priorSha === row.sha || w.targetSha && row.sha !== w.targetSha || !numeric && row.ref !== w.targetId ||
        numeric && row.id !== Number(w.targetId) || !['success', 'failed', 'canceled'].includes(String(row.status))) return pending;
    const data: PipelineEvent = { object_kind: 'pipeline', project: { id: project }, object_attributes: {
      id: pid.parse(row.id), sha: commit.parse(row.sha), ref: refName.parse(row.ref), status: String(row.status) } };
    return { terminal: true, summary: 'GitLab 流水线状态为 ' + row.status, data };
  }

  async function onPipelineEvent(event: PipelineEvent) {
    if (event.object_attributes.status !== 'failed') return;
    const project = event.project.id, pipelineId = event.object_attributes.id;
    const base = '/' + pid.parse(project);
    const jobs = await reader.pages(base + '/pipelines/' + pid.parse(pipelineId) + '/jobs').catch(() => []);
    const job = jobs.find(j => j.status === 'failed' && !j.allow_failure);
    if (!job || !pid.safeParse(job.id).success) return;
    const trace = await get(base + '/jobs/' + job.id + '/trace').then(res => readTail(res, limits.maxBytes, [readToken]))
      .catch(() => undefined);
    const reason = typeof job.failure_reason === 'string' ? job.failure_reason : '原因未知';
    const tail = trace?.data ? redactOutbound(trace.data, [readToken], true).trim().slice(-1500) : '';
    return redactOutbound('失败作业 ' + String(job.name) + '，GitLab 记录为 ' + reason + '。' +
      (tail ? '脱敏日志尾段：\n' + tail : '未取得日志，根因未知。'), [readToken], true);
  }

  async function onPushEvent(event: PushEvent) {
    const project = event.project.id;
    const candidatesForPush = config.currentProjects().filter(p => p.promotion?.autoMerge &&
      Number(p.repositories[p.promotion.repository]?.projectId) === project && event.ref === 'refs/heads/' + p.promotion.sourceBranch);
    if (candidatesForPush.length > 1) return 'unverified';
    const [spec] = candidatesForPush;
    if (!executor || !spec?.promotion || event.after === '0'.repeat(40)) return;
    const { sourceBranch, targetBranch, requireGreenPipeline = true, requiredJobs = [] } = spec.promotion;
    const sha = commit.parse(event.after);
    const root = '/' + project;
    const branches = 'source_branch=' + encodeURIComponent(sourceBranch) + '&target_branch=' + encodeURIComponent(targetBranch);
    const mrs = () => reader.pages(root + '/merge_requests?state=opened&' + branches);
    const head = await reader.json(root + '/repository/branches/' + encodeURIComponent(sourceBranch));
    if (z.object({ id: commit }).parse(head?.commit).id !== sha) return 'stale';
    const room: Partition = { channel: 'gitlab', permissionDomain: config.permissionDomain, projectId: project,
      topic: 'push/' + sha, speakerId: String(config.botId), audience: 'restricted', threadScope: 'timeline', internal: false };
    if (requireGreenPipeline || requiredJobs.length) {
      const pipeline = (await reader.pages(root + '/pipelines?sha=' + sha + '&ref=' + encodeURIComponent(sourceBranch), true))[0];
      if (!pipeline || ['created', 'running', 'pending', 'preparing', 'waiting_for_resource', 'scheduled'].includes(String(pipeline.status))) {
        if (!relay) return 'pending';
        const now = Date.now();
        const c = await relay.ensureCase({ originChannel: 'policy', permissionDomain: room.permissionDomain,
          originProjectId: String(project), originTopic: room.topic, speakerId: room.speakerId, audience: room.audience,
          threadScope: room.threadScope, internal: false, sessionId: digest([project, sha]) });
        await relay.registerWatch(c.caseId, { kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab', projectId: project, targetId: sourceBranch,
          targetSha: sha, watchId: digest([project, sourceBranch, sha]), createdAt: new Date(now).toISOString(),
          timeoutAt: new Date(now + 3600000).toISOString(), metadata: { push: event } });
        return 'pending';
      }
      if (pipeline.status !== 'success' || pipeline.sha !== sha || pipeline.ref !== sourceBranch) return 'red';
      const jobs = await reader.pages(root + '/pipelines/' + pid.parse(pipeline.id) + '/jobs');
      if (!jobs.length || jobs.some(j => j.allow_failure !== true && j.status !== 'success') ||
          requiredJobs.some(name => !jobs.some(j => j.name === name && j.status === 'success'))) return 'red';
    }
    const { openOperation = spec.id + '.repo.gitlab.open-mr', mergeOperation = spec.id + '.repo.gitlab.merge-mr' } = spec.promotion;
    async function run(operation: string, mrIid?: number) {
      let c, grantId;
      try {
        c = await executor!.prepare(room, operation, { expectedSourceSha: sha, ...(mrIid && { mrIid }) });
        grantId = await executor!.authorizeByPolicy(c.id, operation);
      } catch { return 'unverified'; }
      const result = await executor!.commit(c.id, grantId);
      return result.receipt?.evidenceSummary.startsWith('CONCURRENT_TARGET_ADVANCE:') ? 'advanced' : result.execution;
    }
    let candidates = await mrs();
    if (!candidates.length) {
      const opened = await run(openOperation);
      if (opened !== 'confirmed') return opened;
      candidates = await mrs();
    }
    let [mr] = candidates;
    if (candidates.length === 1 && mr) {
      const checking = ['unchecked', 'preparing', 'checking'];
      for (let attempt = 0; attempt < 15; attempt++) {
        if (!checking.includes(String(mr.merge_status ?? '')) && !checking.includes(String(mr.detailed_merge_status ?? ''))) break;
        await delay(500);
        mr = await reader.json(root + '/merge_requests/' + pid.parse(mr.iid));
      }
    }
    if (candidates.length !== 1 || mr.source_branch !== sourceBranch || mr.target_branch !== targetBranch ||
        mr.state !== 'opened' || mr.sha !== sha || mr.draft || mr.has_conflicts !== false) return 'conflict';
    const iid = pid.parse(mr.iid);
    const paths = spec.promotion.allowedPaths;
    if (paths) {
      const changes = await reader.json(root + '/merge_requests/' + iid + '/changes');
      const files = z.array(z.object({ old_path: z.string(), new_path: z.string() })).nonempty().safeParse(changes.changes);
      if (changes.overflow !== false || changes.sha !== sha || !files.success ||
          files.data.some(f => [f.old_path, f.new_path].some(path => !isValidRepoPath(path) || !allowsPath(paths, path))))
        return 'unverified';
    }
    return run(mergeOperation, iid);
  }
  return { onPushEvent, onPipelineEvent, checkLiveWatch };
}

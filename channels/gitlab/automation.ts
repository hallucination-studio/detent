import { z } from 'zod';
import { bounds, isPermittedServiceOrigin, redactOutbound, responseBytes } from '../../executor/connectors/types.ts';
import { commit, refName } from '../../executor/connectors/git.ts';
import { readTail } from '../../executor/exchange/http.ts';
import type { HubProjectSpec } from '../../executor/hub.ts';
import type { CaseWatch, RelayStore } from '../../executor/relay/store.ts';
import type { DeliveryOutbox } from '../../executor/relay/control-plane.ts';
import { digest } from '../../executor/seal.ts';
import type { GitLabClient } from '../../gitlab/src/index.ts';
import type { UnattendedWakeLimiter } from '../engine.ts';
import type { PipelineEvent, PushEvent } from './events.ts';

/**
 * Thin GitLab read helpers and event-to-wake forwarding.
 * Imperative branch promotion state machines have been retired under Route B:
 * stock DSH + `hub/skills/` decide how to respond to push/pipeline events.
 */
export async function reportPromotionOutcome(
  client: Pick<GitLabClient, 'createNote' | 'createCommitComment'>,
  info: { projectId: number; sha: string; outcome: string; mrIid?: number; sourceBranch?: string; targetBranch?: string; detail?: string },
  opts: { outbox?: DeliveryOutbox; permissionDomain?: string; baseUrl?: string; readToken?: string; send?: typeof fetch } = {},
): Promise<void> {
  const label = info.sourceBranch && info.targetBranch ? `${info.sourceBranch} → ${info.targetBranch}` : '分支事件';
  const body = `**${label} 状态通知**\n\n状态：${info.outcome}（提交 \`${info.sha.slice(0, 12)}\`）${info.detail ? '\n\n' + info.detail : ''}`;
  let mrIid = info.mrIid;
  if (!mrIid && opts.baseUrl && opts.readToken && info.sourceBranch && info.targetBranch) {
    try {
      const qs = `state=opened&source_branch=${encodeURIComponent(info.sourceBranch)}&target_branch=${encodeURIComponent(info.targetBranch)}`;
      const res = await gitlabGet(opts.baseUrl, opts.readToken, `/${info.projectId}/merge_requests?${qs}`, opts.send);
      const list = z.array(z.object({ iid: z.int().positive(), sha: z.string().optional() })).parse(await json(res));
      const exact = list.filter(m => !m.sha || m.sha === info.sha);
      if (exact.length === 1) mrIid = exact[0].iid;
    } catch (err) {
      console.warn('MR_LOOKUP_FAILED', info.projectId, err instanceof Error ? err.message : 'UNKNOWN');
    }
  }
  const dedupKey = digest(['promotion-report', info.projectId, info.sha, info.outcome, mrIid ?? 'commit']);
  if (opts.outbox) {
    await opts.outbox.enqueue({
      dedupKey,
      ...(opts.permissionDomain ? { permissionDomain: opts.permissionDomain } : {}),
      channel: 'gitlab',
      destination: mrIid ? `project/${info.projectId}/mr/${mrIid}` : `project/${info.projectId}/commit/${info.sha}`,
      kind: 'notice',
      payload: { projectId: info.projectId, sha: info.sha, mrIid, body },
    });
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
  relay?: RelayStore; send?: typeof fetch; limiter?: UnattendedWakeLimiter;
  evaluateAdapterWatch?: (watch: CaseWatch) => Promise<{ terminal: boolean; summary: string; data?: unknown }>;
}) {
  const { relay, baseUrl, readToken, send } = config;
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
    if (config.evaluateAdapterWatch && w.resourceKey) return config.evaluateAdapterWatch(w);
    if (w.binding && w.binding !== 'gitlab') {
      return config.evaluateAdapterWatch ? config.evaluateAdapterWatch(w) : pending;
    }
    if (w.adapterId === 'gitlab.mr') {
      const project = pid.parse(Number(w.projectId));
      const mr = await reader.json('/' + project + '/merge_requests/' + pid.parse(Number(w.targetId)));
      if (w.targetSha && mr?.sha !== w.targetSha) return pending;
      return { terminal: mr?.state === 'merged' || mr?.state === 'closed', summary: 'GitLab MR 状态为 ' + mr?.state };
    }
    if (w.adapterId === 'gitlab.pipeline') {
      const project = pid.parse(Number(w.projectId));
      const numeric = /^\d+$/.test(w.targetId);
      const item = numeric
        ? await reader.json('/' + project + '/pipelines/' + pid.parse(Number(w.targetId)))
        : (await reader.pages('/' + project + '/pipelines?ref=' + encodeURIComponent(refName.parse(w.targetId)) +
          (w.targetSha ? '&sha=' + commit.parse(w.targetSha) : ''), true))[0];
      if (!item || w.metadata?.priorSha === item.sha || w.targetSha && item.sha !== w.targetSha || !numeric && item.ref !== w.targetId ||
          numeric && item.id !== Number(w.targetId) || !['success', 'failed', 'canceled'].includes(String(item.status))) return pending;
      const data: PipelineEvent = { object_kind: 'pipeline', project: { id: project }, object_attributes: {
        id: pid.parse(item.id), sha: commit.parse(item.sha), ref: refName.parse(item.ref), status: String(item.status) } };
      return { terminal: true, summary: 'GitLab 流水线状态为 ' + item.status, data };
    }
    return config.evaluateAdapterWatch ? config.evaluateAdapterWatch(w) : pending;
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

  /**
   * Thin event-to-wake forwarding for push events:
   * opens/resumes a Case for matching configured projects and enqueues a `WEBHOOK` wakeup
   * so stock DSH decides what action (if any) to take under `hub/skills/` and `hub/policies/`.
   */
  async function onPushEvent(event: PushEvent): Promise<'forwarded' | 'ignored'> {
    if (!relay || event.after === '0'.repeat(40)) return 'ignored';
    const project = event.project.id;
    const branch = event.ref.replace(/^refs\/heads\//, '');
    const matching = config.currentProjects().some(p =>
      Object.values(p.repositories).some(r => Number(r.projectId) === project) &&
      Boolean(p.promotion && p.promotion.sourceBranch === branch));
    if (!matching) return 'ignored';
    const sha = commit.parse(event.after);
    if (config.limiter?.allow(JSON.stringify([config.permissionDomain, 'gitlab-push', project, branch])) === false) {
      console.warn('GITLAB_PUSH_THROTTLED', project, branch);
      return 'ignored';
    }
    const c = await relay.ensureCase({
      originChannel: 'webhook',
      permissionDomain: config.permissionDomain,
      originProjectId: String(project),
      originTopic: `push/${branch}/${sha.slice(0, 12)}`,
      threadScope: 'push/' + branch,
      speakerId: 'system:gitlab-webhook',
      audience: 'restricted',
      internal: false,
      sessionId: 'session-' + digest([config.permissionDomain, 'push', project, branch]).slice(0, 32),
    });
    await relay.enqueueWakeup({
      caseId: c.caseId,
      kind: 'WEBHOOK',
      dedupKey: digest(['gitlab-push', project, branch, event.before, sha]),
      payload: {
        source: 'gitlab',
        eventKind: 'push',
        projectId: project,
        branch,
        sha,
        before: event.before,
        summary: `GitLab 项目 ${project} 分支 ${branch} 收到推送提交 ${sha.slice(0, 12)}。`,
      },
    });
    return 'forwarded';
  }

  return { onPushEvent, onPipelineEvent, checkLiveWatch };
}

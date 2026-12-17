import { z } from 'zod';
import { gitlabReader, GitLabObserver } from '../../executor/connectors/gitlab-ops.ts';
import { bounds } from '../../executor/connectors/types.ts';
import { commit, refName } from '../../executor/connectors/git.ts';
import { JumpServer, type JumpServerConfig } from '../../executor/connectors/jumpserver.ts';
import type { HubProjectSpec } from '../../executor/hub.ts';
import type { CaseWatch, RelayStore } from '../../executor/relay/store.ts';
import type { ExecutorService } from '../../executor/service.ts';
import { digest } from '../../executor/seal.ts';
import type { Partition } from '../colleague.ts';
import type { PipelineEvent, PushEvent } from './inbox.ts';

export function automation(config: {
  baseUrl: string; readToken: string; botId: number; permissionDomain: string; currentProjects: () => HubProjectSpec[];
  executor?: ExecutorService; relay?: RelayStore; jumpserver?: JumpServerConfig; send?: typeof fetch;
}) {
  const { executor, relay, baseUrl, readToken, send } = config;
  const reader = gitlabReader(baseUrl, readToken, send);
  const pid = z.int().positive();
  const limits = bounds.parse({});
  async function checkLiveWatch(w: CaseWatch) {
    const pending = { terminal: false, summary: '尚未核实终态' };
    if (w.kind === 'timer') return { terminal: Date.parse(w.timeoutAt) <= Date.now(), summary: '约定的复查时间已到。' };
    if (w.kind === 'jumpserver_job') return new JumpServer(config.jumpserver ?? {}, limits).jobStatus(w.targetId);
    const project = pid.parse(w.projectId);
    const base = '/' + project;
    const numeric = /^\d+$/.test(w.targetId);
    if (w.kind === 'gitlab_mr') {
      const mr = await reader.json(base + '/merge_requests/' + pid.parse(Number(w.targetId)));
      if (w.targetSha && mr?.sha !== w.targetSha) return pending;
      return { terminal: mr?.state === 'merged' || mr?.state === 'closed', summary: 'GitLab MR 状态为 ' + mr?.state };
    }
    const row = numeric ? await reader.json(base + '/pipelines/' + pid.parse(Number(w.targetId))) :
      (await reader.pages(base + '/pipelines?ref=' + encodeURIComponent(refName.parse(w.targetId)) +
        (w.targetSha ? '&sha=' + commit.parse(w.targetSha) : ''), () => true))[0];
    if (!row || w.metadata?.priorSha === row.sha || w.targetSha && row.sha !== w.targetSha || !numeric && row.ref !== w.targetId ||
        numeric && row.id !== Number(w.targetId) || !['success', 'failed', 'canceled'].includes(String(row.status))) return pending;
    const data: PipelineEvent = { object_kind: 'pipeline', project: { id: project }, object_attributes: {
      id: pid.parse(row.id), sha: commit.parse(row.sha), ref: refName.parse(row.ref), status: String(row.status) } };
    return { terminal: true, summary: 'GitLab 流水线状态为 ' + row.status, data };
  }

  async function onPipelineEvent(event: PipelineEvent) {
    if (event.object_attributes.status !== 'failed') return;
    const project = event.project.id, pipelineId = event.object_attributes.id;
    const observer = new GitLabObserver({ baseUrl, readToken, level: 'confidential', allowedProjects: [project] }, send);
    const jobs = await observer.read({ project, operation: 'pipeline_jobs', pipelineId }, 'confidential', limits);
    const job = Array.isArray(jobs.data) && jobs.data.find(j => j.status === 'failed' && !j.allow_failure);
    if (!job || !pid.safeParse(job.id).success) return;
    const trace = await observer.read({ project, operation: 'job_trace', jobId: job.id }, 'confidential', limits);
    const reason = typeof job.failure_reason === 'string' ? job.failure_reason : '原因未知';
    return '失败作业 ' + String(job.name) + '，GitLab 记录为 ' + reason + '。' +
      (typeof trace.data === 'string' && trace.data.trim() ? '已取得脱敏日志，具体根因仍需核查。' : '未取得日志，根因未知。');
  }

  async function onPushEvent(event: PushEvent) {
    const project = event.project.id;
    const spec = config.currentProjects().find(p => p.appProjectId === project &&
      p.promotion?.autoMerge && event.ref === 'refs/heads/' + p.promotion.sourceBranch);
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
      const pipeline = (await reader.pages(root + '/pipelines?sha=' + sha + '&ref=' + encodeURIComponent(sourceBranch), () => true))[0];
      if (!pipeline || ['created', 'running', 'pending', 'preparing', 'waiting_for_resource', 'scheduled'].includes(String(pipeline.status))) {
        if (!relay) return 'pending';
        const now = Date.now();
        const c = await relay.ensureCase({ originChannel: 'policy', permissionDomain: room.permissionDomain,
          originProjectId: String(project), originTopic: room.topic, speakerId: room.speakerId, audience: room.audience,
          threadScope: room.threadScope, internal: false, sessionId: digest([project, sha]) });
        await relay.registerWatch(c.caseId, { kind: 'gitlab_pipeline', projectId: project, targetId: sourceBranch,
          targetSha: sha, watchId: digest([project, sourceBranch, sha]), createdAt: new Date(now).toISOString(),
          timeoutAt: new Date(now + 3600000).toISOString(), metadata: { push: event } });
        return 'pending';
      }
      if (pipeline.status !== 'success' || pipeline.sha !== sha || pipeline.ref !== sourceBranch) return 'red';
      const jobs = await reader.pages(root + '/pipelines/' + pid.parse(pipeline.id) + '/jobs');
      if (!jobs.length || jobs.some(j => j.allow_failure !== true && j.status !== 'success') ||
          requiredJobs.some(name => !jobs.some(j => j.name === name && j.status === 'success'))) return 'red';
    }
    async function run(suffix: string, mrIid?: number) {
      const operation = spec!.id + '.app.' + suffix;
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
      const opened = await run('open_mr');
      if (opened !== 'confirmed') return opened;
      candidates = await mrs();
    }
    const [mr] = candidates;
    if (candidates.length !== 1 || mr.source_branch !== sourceBranch || mr.target_branch !== targetBranch ||
        mr.state !== 'opened' || mr.sha !== sha || mr.draft || mr.has_conflicts === true) return 'conflict';
    return run('promote', pid.parse(mr.iid));
  }
  return { onPushEvent, onPipelineEvent, checkLiveWatch };
}

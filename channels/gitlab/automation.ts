import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { COMMIT_SHA_RE, DEFAULT_WORK_BRANCH_PREFIXES, classification, partitionSchema, visible,
  type Classification, type GatewayService, type HubGovernance, type HubWakeupSpec } from '../../executor/contracts.ts';
import type { CaseWatch, RelayStore } from '../../executor/relay/store.ts';
import { digest } from '../../executor/seal.ts';
import { isPermittedServiceOrigin, redactOutbound } from '../../gitlab/src/index.ts';
import { UnattendedWakeLimiter } from '../engine.ts';
import { readPointer } from '../webhooks/generic.ts';
import { gitlabEventKey, type PipelineEvent, type PushEvent } from './events.ts';

type Event = PushEvent | PipelineEvent;
const branchOf = (e: Event) => e.object_kind === 'push' ? e.ref.replace(/^refs\/heads\//, '') : e.object_attributes.ref;
const positive = z.int().positive();
const row = z.record(z.string(), z.unknown());
const pending = { terminal: false, summary: '尚未核实终态。' };

export function matchGitLabWakeups(governance: HubGovernance, event: Event): HubWakeupSpec[] {
  const branch = branchOf(event);
  return governance.wakeups.filter(rule => {
    if (rule.kind !== 'gitlab_push' && rule.kind !== 'gitlab_pipeline') return false;
    if (String(rule.repo) !== String(event.project.id) && rule.repo !== event.project.path_with_namespace) return false;
    if (rule.branch !== undefined && rule.branch !== branch) return false;
    return rule.kind === 'gitlab_push' ? event.object_kind === 'push' && event.ref.startsWith('refs/heads/')
      : event.object_kind === 'pipeline' && rule.statuses.some(status => status === event.object_attributes.status);
  });
}

interface Reader {
  baseUrl: string;
  readToken: string;
  send?: typeof fetch;
  secrets?: readonly string[];
}

async function get(opts: Reader, path: string) {
  if (!isPermittedServiceOrigin(opts.baseUrl) || !opts.readToken.trim()) throw Error('INVALID_GITLAB_SOURCE');
  const root = opts.baseUrl.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4/projects/';
  const res = await (opts.send ?? fetch)(root + path, { method: 'GET', redirect: 'error',
    signal: AbortSignal.timeout(8000), headers: { 'PRIVATE-TOKEN': opts.readToken } });
  if (res.status === 200) return res;
  await res.body?.cancel();
  throw Error('GITLAB_READ_FAILED');
}

async function read(opts: Reader, path: string, tail = false) {
  const res = await get(opts, path);
  if (!res.body) throw Error('EMPTY_RESPONSE');
  const reader = res.body.getReader();
  let bytes = Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (tail) bytes = Buffer.concat([bytes, value]).subarray(-65536);
    else {
      if ((size += value.length) > 8 << 20) {
        await reader.cancel();
        throw Error('RESPONSE_TOO_LARGE');
      }
      chunks.push(Buffer.from(value));
    }
  }
  return (tail ? bytes : Buffer.concat(chunks)).toString();
}

export async function extractFailedPipelineSummary(projectId: number, pipelineId: number, opts: Reader) {
  const base = positive.parse(projectId) + '/pipelines/' + positive.parse(pipelineId) + '/jobs';
  const secrets = [opts.readToken, ...opts.secrets ?? []];
  for (let page = 1; page <= 10; page++) {
    const batch = z.array(row).max(100).parse(JSON.parse(await read(opts, base + '?scope[]=failed&per_page=100&page=' + page)));
    const job = batch.find(j => j.status === 'failed' && j.allow_failure !== true);
    if (job) {
      const trace = await read(opts, projectId + '/jobs/' + positive.parse(job.id) + '/trace', true).catch(() => '');
      const tail = redactOutbound(trace, secrets, true).trim().slice(-1500).toWellFormed();
      const name = redactOutbound(String(job.name ?? job.id), secrets, true).slice(0, 128);
      return '失败作业 ' + name + '。' + (tail ? '脱敏日志尾段\n' + tail : '未取得日志，根因未知。');
    }
    if (batch.length < 100) break;
  }
}

export async function checkLiveWatch(w: CaseWatch, opts: Partial<Reader> & { gateway?: GatewayService; serviceId?: string } = {}) {
  if (w.kind === 'timer') return { terminal: Date.parse(w.timeoutAt) <= Date.now(), summary: '约定的复查时间已到。' };
  if (w.kind === 'http_poll') {
    const owner = partitionSchema.safeParse(w.metadata?.owner);
    const session = w.metadata?.sessionId;
    if (!owner.success || typeof session !== 'string' || !opts.gateway || !w.serviceId || !w.path) return pending;
    const result = await opts.gateway.dispatch(owner.data, session,
      { carrier: 'http', serviceId: w.serviceId, method: 'GET', path: w.path, readOnly: true, responseMode: 'json' });
    if (result.outcome !== 'executed' || result.status < 200 || result.status >= 300 || result.truncated ||
        !classification.safeParse(result.taintLevel).success || !visible(result.taintLevel, owner.data.audience)) return pending;
    const value = w.statusPath ? readPointer(result.data, w.statusPath) : result.data;
    if (value === undefined || w.expectedValue !== undefined && !isDeepStrictEqual(w.expectedValue, value) ||
        w.terminalStatuses && !w.terminalStatuses.includes(String(value))) return pending;
    return { terminal: true, summary: 'HTTP 复查条件已满足。', data: value };
  }
  const repo = String(w.repo ?? w.projectId ?? '');
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(repo) || repo.split('/').some(s => s === '.' || s === '..')) return pending;
  const project = encodeURIComponent(repo);
  const direct = opts.baseUrl && opts.readToken && (!w.serviceId || w.serviceId === opts.serviceId);
  const getJson = async (path: string, query?: Record<string, string>) => {
    if (direct) {
      const qs = query && Object.keys(query).length ? '?' + new URLSearchParams(query).toString() : '';
      return JSON.parse(await read({ ...opts, baseUrl: opts.baseUrl!, readToken: opts.readToken! }, path + qs));
    }
    const owner = partitionSchema.safeParse(w.metadata?.owner);
    const session = w.metadata?.sessionId;
    if (!owner.success || typeof session !== 'string' || !opts.gateway) return undefined;
    const services = await opts.gateway.listServices(owner.data);
    const gitService = w.serviceId
      ? services.find(s => s.kind === 'git' && s.id === w.serviceId)
      : services.find(s => s.kind === 'git');
    if (!gitService) return undefined;
    const res = await opts.gateway.dispatch(owner.data, session, {
      carrier: 'git', serviceId: gitService.id, action: 'api_get',
      path: '/projects/' + path, ...(query && Object.keys(query).length ? { query } : {}),
    });
    if (res.outcome !== 'executed' || res.status < 200 || res.status >= 300 || res.truncated) return undefined;
    return res.data;
  };
  if (w.kind === 'gitlab_mr') {
    const iid = positive.parse(Number(w.targetId));
    const raw = await getJson(project + '/merge_requests/' + iid);
    if (raw === undefined) return pending;
    const mr = row.parse(raw);
    if (mr.iid !== iid || w.targetSha && w.targetSha !== mr.sha ||
        !(w.terminalStatuses ?? ['merged', 'closed']).includes(String(mr.state))) return pending;
    return { terminal: true, summary: 'GitLab MR 状态为 ' + mr.state, data: { iid, state: mr.state, sha: mr.sha } };
  }
  const bySha = COMMIT_SHA_RE.test(w.targetId);
  const numeric = !bySha && /^\d+$/.test(w.targetId);
  const path = project + '/pipelines';
  const query = new URLSearchParams(bySha ? { sha: w.targetId } : { ref: w.targetId });
  if (w.targetSha) query.set('sha', w.targetSha);
  const listRaw = await getJson(path + (numeric ? '/' + positive.parse(Number(w.targetId)) : ''),
    numeric ? undefined : Object.fromEntries(query.entries()));
  if (listRaw === undefined) return pending;
  const item = numeric ? row.parse(listRaw) : z.array(row).parse(listRaw)[0];
  if (!item || !COMMIT_SHA_RE.test(String(item.sha)) || item.sha === w.metadata?.priorSha ||
      w.targetSha && item.sha !== w.targetSha || (numeric ? item.id !== Number(w.targetId)
        : bySha ? item.sha !== w.targetId : item.ref !== w.targetId) ||
      !(w.terminalStatuses ?? ['success', 'failed', 'canceled']).includes(String(item.status))) return pending;
  return { terminal: true, summary: 'GitLab 流水线状态为 ' + item.status,
    data: { id: item.id, ref: item.ref, sha: item.sha, status: item.status } };
}

export function automation(config: Reader & {
  permissionDomain: string; currentGovernance: () => HubGovernance; relay: RelayStore;
  limiter?: UnattendedWakeLimiter; gateway?: GatewayService; serviceId?: string;
  workBranchPrefixes?: readonly string[]; traceLevel?: Classification;
  canReadWatch?: (watch: CaseWatch) => Promise<boolean>;
}) {
  const { relay, permissionDomain } = config;
  const limiter = config.limiter ?? new UnattendedWakeLimiter();

  async function forward(event: Event) {
    const branch = branchOf(event);
    const sha = event.object_kind === 'push' ? event.after : event.object_attributes.sha;
    if (!COMMIT_SHA_RE.test(sha) || /^0+$/.test(sha)) return 0;
    const failed = event.object_kind === 'pipeline' && event.object_attributes.status === 'failed';
    const repair = failed && (config.workBranchPrefixes ?? DEFAULT_WORK_BRANCH_PREFIXES).some(prefix => branch.startsWith(prefix));
    const governance = config.currentGovernance();
    let count = 0;
    let trace: Promise<string | undefined> | undefined;
    for (const rule of matchGitLabWakeups(governance, event)) {
      if (rule.kind !== 'gitlab_push' && rule.kind !== 'gitlab_pipeline') continue;
      const key = [permissionDomain, event.project.id, branch, rule.id];
      if (!limiter.allow(digest(key))) continue;
      const c = await relay.ensureCase({
        permissionDomain, originChannel: 'webhook', originProjectId: rule.project,
        originTopic: rule.kind + '/' + rule.id + '/' + event.project.id + '/' + branch,
        threadScope: rule.id, speakerId: 'system:gitlab-webhook', internal: false, audience: rule.audience,
        sessionId: 'session-' + digest([...key, rule.project, rule.audience]),
      });
      const detail = failed && visible(config.traceLevel ?? 'confidential', rule.audience)
        ? await (trace ??= extractFailedPipelineSummary(event.project.id, event.object_attributes.id, config).catch(() => undefined))
        : undefined;
      const description = event.object_kind === 'pipeline'
        ? '流水线 ' + event.object_attributes.id + ' 状态为 ' + event.object_attributes.status : '收到推送';
      const input = { caseId: c.caseId, dedupKey: digest([rule.id, gitlabEventKey(event)]),
        payload: { source: 'gitlab', eventKind: rule.kind, projectId: event.project.id, branch, sha,
          summary: [rule.prompt, branch + ' ' + description + '，提交 ' + sha + '。', detail].filter(Boolean).join('\n'),
          data: event.object_kind === 'pipeline' ? event.object_attributes : { before: event.before } } };
      if (repair) {
        const result = await relay.enqueueRepairWakeup({ ...input, kind: 'PIPELINE_FAILED' }, digest([branch, detail ?? sha]));
        if (result.blocked) console.warn('SELF_REPAIR_STOPPED', c.caseId);
        if (result.inserted) count++;
      } else if ((await relay.enqueueWakeup({ ...input, kind: 'WEBHOOK' })).inserted) count++;
    }
    return count;
  }

  return {
    onPushEvent: (event: PushEvent) => forward(event),
    onPipelineEvent: (event: PipelineEvent) => forward(event),
    async checkLiveWatch(watch: CaseWatch) {
      if (config.canReadWatch && !await config.canReadWatch(watch)) return pending;
      return checkLiveWatch(watch, config);
    },
  };
}

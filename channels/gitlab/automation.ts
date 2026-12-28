import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { COMMIT_SHA_RE, DEFAULT_WORK_BRANCH_PREFIXES, MAX_SELF_REPAIR_ATTEMPTS, classification, matchesBranchPattern, partitionSchema, visible,
  type Classification, type GatewayService, type HubGovernance, type HubWakeupSpec, type Partition } from '../../executor/contracts.ts';
import type { CaseWatch, ClaimedWakeup, RelayStore } from '../../executor/relay/store.ts';
import type { DeliveryOutbox } from '../../executor/relay/control-plane.ts';
import { digest } from '../../executor/seal.ts';
import { assemble, isPermittedServiceOrigin, redactOutbound, signedReply, type GitLabClient, type Topic } from '../../gitlab/src/index.ts';
import { signPreassembled } from '../../gitlab/src/outbound.ts';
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
    if (rule.branch !== undefined && !matchesBranchPattern(rule.branch, branch)) return false;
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
  throw Error('GITLAB_READ_FAILED', { cause: res.status });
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
      { carrier: 'http', serviceId: w.serviceId, method: 'GET', path: w.path, readOnly: true, responseMode: 'json',
        ...(w.query ? { query: w.query } : {}), ...(w.headers ? { headers: w.headers } : {}) });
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
      try {
        return JSON.parse(await read({ ...opts, baseUrl: opts.baseUrl!, readToken: opts.readToken! }, path + qs));
      } catch (error) {
        if (error instanceof Error && error.cause === 404) return undefined;
        throw error;
      }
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
  const bySha = w.targetKind === 'sha' || w.targetKind === undefined && COMMIT_SHA_RE.test(w.targetId);
  const inferId = w.targetKind === undefined && !bySha && /^\d+$/.test(w.targetId);
  const path = project + '/pipelines';
  let item: z.infer<typeof row> | undefined;
  if (w.targetKind === 'pipeline_id' || inferId) {
    const id = positive.safeParse(Number(w.targetId));
    const raw = id.success ? await getJson(path + '/' + id.data) : undefined;
    if (raw !== undefined) item = row.parse(raw);
    if (inferId && w.targetSha && item?.sha !== w.targetSha) item = undefined;
    if (!item && !inferId || item && item.id !== id.data) return pending;
  }
  if (!item) {
    const query = bySha ? { sha: w.targetId } : { ref: w.targetId, ...(w.targetSha && { sha: w.targetSha }) };
    const raw = await getJson(path, query);
    if (raw === undefined) return pending;
    item = z.array(row).parse(raw)[0];
    if (!item || (bySha ? item.sha !== w.targetId : item.ref !== w.targetId)) return pending;
  }
  if (!COMMIT_SHA_RE.test(String(item.sha)) || item.sha === w.metadata?.priorSha ||
      w.targetSha && item.sha !== w.targetSha ||
      !(w.terminalStatuses ?? ['success', 'failed', 'canceled']).includes(String(item.status))) return pending;
  return { terminal: true, summary: 'GitLab 流水线状态为 ' + item.status,
    data: { id: item.id, ref: item.ref, sha: item.sha, status: item.status } };
}

interface ReplyContext {
  client: GitLabClient;
  settings: { projectId: number; signingKey: string; permissionDomain?: string };
  allowedProjectIds: (projectId: number) => boolean;
  secrets: string[];
}

interface UnattendedContext extends Pick<ReplyContext, 'client' | 'allowedProjectIds'> {
  room: Partition;
  currentGovernance: () => HubGovernance;
  gateway?: Pick<GatewayService, 'proposal' | 'thread'>;
}

const numericId = (value: unknown) => /^[1-9]\d*$/.test(String(value)) && Number.isSafeInteger(Number(value))
  ? Number(value) : undefined;

async function resolveRepoId(rawRepo: number | string, client: GitLabClient): Promise<number | undefined> {
  const direct = numericId(rawRepo);
  if (direct !== undefined) return direct;
  if (typeof rawRepo !== 'string' || !rawRepo.trim()) return undefined;
  try {
    const project = await client.getProject(rawRepo);
    return project.path_with_namespace === rawRepo ? project.id : undefined;
  } catch (err) {
    const code = err instanceof Error ? err.message : '';
    if (code === 'GITLAB_HTTP_404' || code === 'PROJECT_CHANGED') return undefined;
    throw err;
  }
}

// Resolve from the current rule or the immutable approval binding, including on outbox delivery.
export async function resolveUnattendedTarget(
  { room, currentGovernance, gateway, client, allowedProjectIds }: UnattendedContext,
  hubProjectId: number, proposalId?: string,
) {
  if (room.internal || !['schedule', 'webhook'].includes(room.channel)) return;
  let projectId: number | undefined, topic: Topic, discussionId: string | undefined;
  let level = room.audience;
  if (proposalId) {
    if (!gateway) return;
    const proposal = await gateway.proposal(proposalId);
    if (proposal.id !== proposalId || !isDeepStrictEqual(proposal.owner, room)) return;
    const thread = await gateway.thread(proposal.id);
    const location = thread?.approvalLocation;
    const iid = numericId(location?.topic.iid);
    if (!thread?.id || !location || !iid || (location.topic.kind !== 'issue' && location.topic.kind !== 'mr')) return;
    projectId = numericId(location.projectId);
    topic = { kind: location.topic.kind, iid };
    discussionId = thread.id;
    level = proposal.level;
  } else {
    const governance = currentGovernance();
    const rules = governance.wakeups.filter(r => r.id === room.threadScope && (r.project ?? 'hub') === room.projectId);
    if (rules.length !== 1) return;
    const [rule] = rules;
    const target = rule.notifyTarget;
    if (rule.audience !== room.audience || !target || (!target.issueIid && !target.mrIid)) return;
    topic = target.issueIid ? { kind: 'issue', iid: target.issueIid } : { kind: 'mr', iid: target.mrIid! };
    if ('repo' in rule) {
      const proj = Object.hasOwn(governance.projects, rule.project) ? governance.projects[rule.project] : undefined;
      if (!proj || !visible(proj.audience, room.audience) ||
          !proj.repos.some(r => String(r) === String(rule.repo))) return;
      projectId = await resolveRepoId(rule.repo, client);
      if (room.speakerId === 'system:gitlab-webhook' && numericId(room.topic.split('/')[2]) !== projectId) return;
    } else if (rule.project) {
      const proj = Object.hasOwn(governance.projects, rule.project) ? governance.projects[rule.project] : undefined;
      if (!proj || !visible(proj.audience, room.audience) || proj.repos.length !== 1) return;
      projectId = await resolveRepoId(proj.repos[0], client);
    } else {
      projectId = hubProjectId;
    }
  }
  if (!projectId || !allowedProjectIds(projectId)) return;
  const aud = discussionId ? await client.resolveWriteAudience(projectId, topic, { discussionId })
    : await client.resolveWriteAudience(projectId, topic);
  if (!aud.verified || !visible(level, aud.level) || !visible(room.audience, aud.level)) return;
  return { projectId, topic, discussionId };
}

export async function deliverGitLabUnattendedReply(options: UnattendedContext & ReplyContext & {
  wake: Pick<ClaimedWakeup, 'kind' | 'payload' | 'dshMessageId'>;
  answer: string; proposals: { size: number }; outbox?: Pick<DeliveryOutbox, 'enqueue'>;
}) {
  const { room, wake, answer, proposals, settings, client, secrets, outbox } = options;
  const settled = wake.kind === 'APPROVAL_SETTLED';
  const proposalId = settled ? wake.payload.proposalId : undefined;
  if (!answer.trim() || proposals.size !== 0 || (settled && !proposalId)) return;
  const target = await resolveUnattendedTarget(options, settings.projectId, proposalId);
  if (!target) return;
  const { projectId, topic, discussionId } = target;
  const conversationRef = digest([room, projectId, topic, discussionId]);
  const turnRef = digest([conversationRef, wake.dshMessageId]);
  const status = settled && wake.payload.receipt?.status !== 'confirmed' ? 'blocked' : 'done';
  const parts = signedReply(answer, { v: 2, conversationRef, turnRef, phase: 'sealed', status, time: new Date().toISOString() },
    settings.signingKey, secrets, [client.baseUrl], { allowLocalRefs: true });
  if (outbox) {
    const body = assemble(parts, secrets);
    await outbox.enqueue({ permissionDomain: room.permissionDomain, channel: 'gitlab', kind: 'reply',
      dedupKey: 'unattended:' + wake.dshMessageId,
      destination: [projectId, topic.kind, topic.iid, discussionId ?? 'timeline'].join('/'),
      payload: { owner: room, projectId, topic, discussionId, proposalId, internal: false, body,
        bodyMac: signPreassembled(body, settings.signingKey) } });
  } else if (discussionId) await client.replyDiscussion(projectId, topic, discussionId, parts, false);
  else await client.createNote(projectId, topic, parts, false);
}

interface RepairBlocked {
  caseId?: string;
  projectId: number; branch: string; sha: string; summary: string; audience: Classification;
  blockReason: 'already_blocked' | 'attempts_exhausted' | 'repeated_failure' | 'elapsed_timeout';
  repairCommits: number;
}

export async function resolveRepairBlockedTopic(
  client: GitLabClient, projectId: number, branch: string, audience: Classification,
  allowedProjectIds: (id: number) => boolean,
): Promise<{ ok: true; topic: Topic } | { ok: false; code: 'WRONG_TARGET' | 'AUDIENCE_CHANGED' }> {
  if (!allowedProjectIds(projectId)) return { ok: false, code: 'WRONG_TARGET' };
  const matches = await client.listOpenMergeRequestsForBranch(projectId, branch);
  if (matches.length !== 1) return { ok: false, code: 'WRONG_TARGET' };
  const [mr] = matches;
  if (mr.state !== 'opened' || mr.source_branch !== branch || mr.source_project_id !== undefined &&
      mr.source_project_id !== projectId || mr.project_id !== undefined && mr.project_id !== projectId) {
    return { ok: false, code: 'WRONG_TARGET' };
  }
  const topic: Topic = { kind: 'mr', iid: positive.parse(mr.iid) };
  const aud = await client.resolveWriteAudience(projectId, topic);
  if (!aud.verified || !visible(audience, aud.level)) return { ok: false, code: 'AUDIENCE_CHANGED' };
  return { ok: true, topic };
}

export async function deliverRepairBlocked(
  info: RepairBlocked,
  { client, settings, allowedProjectIds, secrets, outbox }: ReplyContext & { outbox?: Pick<DeliveryOutbox, 'enqueue'> },
) {
  const { caseId, projectId, branch, sha, audience, blockReason, repairCommits } = info;
  if (!allowedProjectIds(projectId) || blockReason === 'already_blocked') return;
  const reason = { attempts_exhausted: '已用完本轮修复额度', repeated_failure: '同一故障重复出现，已达次数上限',
    elapsed_timeout: '已超过本轮修复时限' }[blockReason];
  const summary = redactOutbound(info.summary, secrets, true).slice(-1600).toWellFormed();
  const body = 'CI 自动修复已停止。' + reason + '。本轮已计入 ' + repairCommits + ' 次，最多 ' +
    MAX_SELF_REPAIR_ATTEMPTS + ' 次。\n\n' + summary;
  const conversationRef = digest(['repair', projectId, branch]);
  const parts = signedReply(body, { v: 2, conversationRef, turnRef: digest([conversationRef, sha, blockReason, repairCommits]),
    phase: 'sealed', status: 'blocked', time: new Date().toISOString() }, settings.signingKey, secrets, [client.baseUrl]);
  if (outbox) {
    const assembled = assemble(parts, secrets);
    await outbox.enqueue({
      permissionDomain: settings.permissionDomain ?? 'hub',
      channel: 'gitlab',
      kind: 'reply',
      caseId,
      dedupKey: 'repair-blocked:' + digest([caseId ?? '', projectId, branch, sha, blockReason, repairCommits]),
      destination: [projectId, 'branch', branch].join('/'),
      payload: { repairBlocked: true, projectId, branch, audience, internal: false, body: assembled,
        bodyMac: signPreassembled(assembled, settings.signingKey) },
    });
    return;
  }
  const resolved = await resolveRepairBlockedTopic(client, projectId, branch, audience, allowedProjectIds);
  if (!resolved.ok) return;
  await client.createNote(projectId, resolved.topic, parts, false);
}

export function automation(config: Reader & {
  permissionDomain: string; currentGovernance: () => HubGovernance; relay: RelayStore;
  limiter?: UnattendedWakeLimiter; gateway?: GatewayService; serviceId?: string;
  workBranchPrefixes?: readonly string[]; traceLevel?: Classification;
  canReadWatch?: (watch: CaseWatch) => Promise<boolean>;
  onRepairBlocked?: (event: RepairBlocked) => Promise<void>;
}) {
  const { relay, permissionDomain } = config;
  const limiter = config.limiter ?? new UnattendedWakeLimiter();

  async function forward(event: Event, opts?: { suppressRepair?: boolean }) {
    const branch = branchOf(event);
    const sha = event.object_kind === 'push' ? event.after : event.object_attributes.sha;
    if (!COMMIT_SHA_RE.test(sha) || /^0+$/.test(sha)) return 0;
    const failed = event.object_kind === 'pipeline' && event.object_attributes.status === 'failed';
    const isWorkBranch = (config.workBranchPrefixes ?? DEFAULT_WORK_BRANCH_PREFIXES).some(prefix => branch.startsWith(prefix));
    if (failed && isWorkBranch && opts?.suppressRepair) return 0;
    const repair = failed && isWorkBranch;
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
        if (result.blocked && result.newlyBlocked !== false) {
          console.warn('SELF_REPAIR_STOPPED', c.caseId);
          try {
            await config.onRepairBlocked?.({ caseId: c.caseId, projectId: event.project.id, branch, sha,
              summary: input.payload.summary, audience: rule.audience,
              blockReason: result.blockReason ?? 'attempts_exhausted',
              repairCommits: result.repairCommits ?? 0 });
          } catch { console.warn('REPAIR_NOTICE_FAILED', c.caseId); }
        }
        if (result.inserted) count++;
      } else if ((await relay.enqueueWakeup({ ...input, kind: 'WEBHOOK' })).inserted) count++;
    }
    return count;
  }

  return {
    onPushEvent: (event: PushEvent) => forward(event),
    onPipelineEvent: (event: PipelineEvent, opts?: { suppressRepair?: boolean }) => forward(event, opts),
    async checkLiveWatch(watch: CaseWatch) {
      if (config.canReadWatch && !await config.canReadWatch(watch)) return pending;
      return checkLiveWatch(watch, config);
    },
  };
}

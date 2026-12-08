import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { mrActionState, watchedStates, type DetentRepository, type WatchMatchResolution } from '../db/repository.js';
import { defineExtensionTool, type ExtensionToolContext } from '../extensions.js';
import { GitLabError, type GitLabClient } from '../gitlab/client.js';
import { isCiStatusEvent } from '../gitlab/webhook.js';
import { escapeTableCell } from '../gitlab/note-streamer.js';
import { configuredSecrets, logError, redactGitUrl } from '../gitlab/redact.js';
import { gitLabPipelineStatuses, type IssueSessionRow, type NormalizedGitLabEvent, type SessionWatchRow, type WatchKind } from '../types.js';

type WatchGitLab = Pick<GitLabClient, 'getProject' | 'getMergeRequest' | 'getMergeRequestApprovals' | 'getIssue' |
  'getPipeline' | 'listPipelines' | 'getPipelineJobs' | 'listDeployments' | 'getDeployment' | 'getTag' | 'listTags' |
  'listProjectHooks' | 'hasApprovalPermission' | 'isBotUser' | 'createIssueNote'>;
type Target = Pick<SessionWatchRow, 'watchKind' | 'targetProjectId' | 'resourceIid' | 'refName' | 'targetStates'>;
const kinds = z.enum(['merge_request', 'pipeline', 'issue', 'deployment', 'tag', 'webhook']);
const name = z.string().trim().min(1).max(255);
const id = z.number().int().positive();
const pipelineStatus = z.enum(gitLabPipelineStatuses);
const targetSchema = z.object({
  kind: kinds, project: z.union([id, name]), iid: id.optional().describe('Issue 或 MR 用项目内 IID，流水线或部署用 API 返回的 id。'), ref: name.optional(),
  pipeline_id: id.optional().describe('流水线 API 返回的全局 pipeline.id。'),
  event_kind: name.regex(/^[a-z][a-z0-9_]*$/).optional(),
  on: z.array(name).min(1).optional().describe('触发监听的具体状态。等待流水线终态可省略 on，默认监听 success、failed、canceled、skipped。'),
});
const requestSchema = targetSchema.partial().extend({
  targets: z.array(targetSchema).min(1).max(20).optional(), reason: z.string().trim().min(1).max(512),
  wait_mode: z.enum(['any', 'all']).default('any'), timeout_hours: z.number().positive().default(168),
});
const defaults: Record<WatchKind, string[]> = {
  merge_request: ['merged', 'closed'], pipeline: ['success', 'failed', 'canceled', 'skipped'], issue: ['closed'],
  deployment: ['success', 'failed', 'canceled'], tag: ['created'], webhook: ['*'],
};

async function normalizeWatchTarget(input: z.infer<typeof targetSchema>, gitlab: WatchGitLab) {
  const { kind, ref, event_kind } = input;
  if (input.pipeline_id && (kind !== 'pipeline' || input.iid && input.iid !== input.pipeline_id))
    throw Error('pipeline_id 仅用于流水线，与 iid 同时填写时必须一致。');
  const iid = input.pipeline_id ?? input.iid;
  if ((kind === 'merge_request' || kind === 'issue') && !iid) throw Error(kind + ' requires iid');
  if ((kind === 'pipeline' || kind === 'deployment') && !iid && !ref) throw Error(kind + ' requires iid or ref');
  if (kind === 'pipeline' && input.on?.some(state => !pipelineStatus.safeParse(state).success))
    throw Error('流水线 on 请使用 GitLab 状态（' + gitLabPipelineStatuses.join('、') + '），等待终态可省略 on。');
  if (kind === 'tag' && (!ref || !/^[^*]+\*?$/.test(ref))) throw Error('tag requires an exact ref or trailing prefix wildcard');
  if (kind === 'webhook' && !event_kind) throw Error('webhook requires event_kind');
  const refName = kind === 'webhook' ? 'kind:' + event_kind + (ref ? ':' + ref : '') : ref ?? null;
  if (refName && refName.length > 255) throw Error('Watch ref exceeds 255 characters');
  const project = await gitlab.getProject(input.project);
  return { watchKind: kind, targetProjectId: project.id, projectPath: project.path_with_namespace,
    resourceIid: iid ?? null, refName, targetStates: input.on ?? defaults[kind] };
}

const matchesTag = (pattern: string, tag: string) =>
  pattern.endsWith('*') ? tag.startsWith(pattern.slice(0, -1)) : tag === pattern;

function webhookTarget(ref: string) {
  const [kind, ...parts] = ref.slice('kind:'.length).split(':');
  return { kind, ref: parts.join(':') };
}

function isNewCommentNote(e: NormalizedGitLabEvent) {
  if (e.kind !== 'note') return false;
  const attrs = e.raw.object_attributes;
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return true;
  const { system, action } = attrs as { system?: unknown; action?: unknown };
  return system !== true && (!action || action === 'create');
}

function eventState(w: SessionWatchRow, e: NormalizedGitLabEvent) {
  const { resourceIid: iid, refName: ref } = w;
  const on = watchedStates(w);
  const state = (...states: (string | undefined)[]) => states.find(s => s && on.includes(s));
  switch (w.watchKind) {
    case 'merge_request':
      if (e.mr?.iid !== iid) return;
      if (e.kind === 'note') return isNewCommentNote(e) ? state('commented') : undefined;
      if (e.kind === 'merge_request') {
        const action = e.action && mrActionState(e.action);
        return state(e.mr?.state, e.status, action);
      }
      return;
    case 'issue':
      if (e.issue?.iid !== iid) return;
      if (e.kind === 'note') return isNewCommentNote(e) ? state('commented') : undefined;
      if (e.kind === 'issue') return state(e.issue?.state, e.status, e.action === 'close' ? 'closed' : e.action);
      return;
    case 'pipeline':
      if (e.kind === 'pipeline' && (iid ? e.pipelineId === iid : e.ref === ref)) return state(e.status);
      return;
    case 'deployment':
      if (e.kind === 'deployment' && (iid ? e.deploymentId === iid : e.environment === ref)) return state(e.status);
      return;
    case 'tag':
      if (e.kind === 'tag_push' && e.ref && matchesTag(ref!, e.ref) && e.raw.checkout_sha !== null &&
          !/^0+$/.test(e.sha ?? '') && e.action !== 'delete') return state('created');
      return;
    case 'webhook': {
      const target = webhookTarget(ref!);
      if (target.kind !== e.kind || (target.ref && target.ref !== e.ref)) return;
      if (iid && iid !== (e.pipelineId ?? e.deploymentId ?? e.mr?.iid ?? e.issue?.iid)) return;
      return state(e.action, e.status, '*');
    }
  }
}

const hookFlags: Record<string, `${string}_events`> = {
  merge_request: 'merge_requests_events', issue: 'issues_events', tag: 'tag_push_events', build: 'job_events',
  release: 'releases_events',
};

async function inspectWebhookCoverage(gitlab: WatchGitLab, publicUrl: string, project: number, watches: Target[]) {
  try {
    const hooks = (await gitlab.listProjectHooks(project)).filter(h => h.url === publicUrl + '/webhooks/gitlab');
    if (!hooks.length) return `Project ${project} has no Detent webhook. Check the hook URL or rerun bootstrap.`;
    const needed = new Set<string>();
    for (const w of watches) {
      const kind = w.watchKind === 'webhook' ? webhookTarget(w.refName!).kind : w.watchKind;
      if (w.watchKind !== 'webhook' && w.targetStates.includes('commented')) needed.add('note');
      if (w.targetStates.some(s => s !== 'commented') || w.watchKind === 'webhook') needed.add(kind);
    }
    const missing = [...needed].map(k => hookFlags[k] ?? `${k}_events` as const).filter(flag => !hooks.some(h => h[flag]));
    if (missing.length) return `Project ${project} webhook is missing ${missing.join(', ')}. Enable the events or rerun bootstrap.`;
  } catch (error) {
    if (!(error instanceof GitLabError && error.status === 403)) logError('watch-hook-coverage', error);
  }
}

interface WatchOptions {
  repo: DetentRepository;
  gitlab: WatchGitLab;
  config: AppConfig;
  wakeQueuedIssue(session: IssueSessionRow): Promise<void>;
}

export class WatchEngine {
  private readonly secrets: string[];
  constructor(private options: WatchOptions) { this.secrets = configuredSecrets(options.config); }

  private async syncMr(project: number, iid: number, state: 'merged' | 'closed', sha: string | null, user?: string) {
    const { repo } = this.options;
    const rows = await repo.findMergeRequest(project, iid);
    await Promise.all(rows.filter(mr => mr.mrState !== state).map(async mr => {
      if (state === 'closed') await repo.markMergeRequestClosed(mr.id);
      else await repo.markMergeRequestMerged(mr.id, sha, user ?? 'unknown', mr.worktreeId, mr.sessionId);
    }));
  }

  private async checkWatchLiveState(watch: Target) {
    const { gitlab } = this.options;
    const { targetProjectId: project, resourceIid: iid, refName: ref } = watch;
    const on = watchedStates(watch);
    const result = (state: string, resource: string, detail = '') =>
      on.includes(state) ? redactGitUrl([resource, state, detail].filter(Boolean).join(' · '), this.secrets) : null;
    switch (watch.watchKind) {
      case 'merge_request': {
        const mr = await gitlab.getMergeRequest(project, iid!);
        const label = `${project}!${iid}`;
        const match = result(mr.state, label, mr.merge_commit_sha ?? '');
        if (mr.state === 'merged' || mr.state === 'closed')
          await this.syncMr(project, iid!, mr.state, mr.merge_commit_sha ?? null, mr.merge_user?.username);
        if (mr.state === 'opened' && !match && on.includes('approved')) {
          const approvals = await gitlab.getMergeRequestApprovals(project, iid!);
          const approved = approvals?.approved ?? (Boolean(approvals?.approved_by?.length) && !approvals?.approvals_left);
          if (approved) return result('approved', label);
        }
        return match;
      }
      case 'pipeline': {
        const p = iid ? await gitlab.getPipeline(project, iid).catch(async error => {
          if (!(error instanceof GitLabError && error.status === 404)) throw error;
          const recent = await gitlab.listPipelines(project, ref ?? undefined);
          const match = recent.find(row => row.iid === iid);
          const hint = match ? '该 IID 对应的 pipeline.id 为 ' + match.id : ref && recent[0] ?
            '该 ref 的最新 pipeline.id 为 ' + recent[0].id : '请用 detent_get_pipeline_status 查询并传入返回的 pipelineId';
          throw Error('项目中找不到 pipeline.id ' + iid + '。' + hint, { cause: error });
        }) : (await gitlab.listPipelines(project, ref!))[0];
        if (!p || !on.includes(p.status)) return null;
        let failedJobs = '';
        if (p.status === 'failed') {
          try {
            const jobs = await gitlab.getPipelineJobs(project, p.id);
            failedJobs = jobs.filter(j => j.status === 'failed').map(j => j.name).join(', ');
          } catch (error) {
            logError('watch-failed-jobs', error);
          }
        }
        return result(p.status, `pipeline ${project}/${p.id} (${p.ref})`, failedJobs);
      }
      case 'deployment': {
        const d = iid ? await gitlab.getDeployment(project, iid) : (await gitlab.listDeployments(project, { environment: ref! }))[0];
        return d ? result(d.status, `deployment ${project}/${d.id} (${d.environment.name})`) : null;
      }
      case 'issue': {
        const issue = await gitlab.getIssue(project, iid!);
        return result(issue.state, `${project}#${iid}`);
      }
      case 'tag': {
        const tag = ref!.endsWith('*') ? (await gitlab.listTags(project, '^' + ref!.slice(0, -1))).find(t => matchesTag(ref!, t.name))
          : await gitlab.getTag(project, ref!);
        return tag ? result('created', `tag ${project}/${tag.name}`, tag.commit.id) : null;
      }
      case 'webhook': return null;
    }
  }

  private async wake(sessionId: string) {
    const { repo, wakeQueuedIssue } = this.options;
    const session = await repo.getSession(sessionId);
    if (!session || session.status === 'DONE') return;
    await wakeQueuedIssue(session);
  }

  private async resolve(matches: WatchMatchResolution[], wakes = new Set<string>()) {
    const { repo, gitlab } = this.options;
    if (!matches.length) return wakes;
    const outcomes = await repo.resolveSessionWatches(matches);
    const completed = outcomes.filter(o => o.action === 'wake');
    for (const outcome of completed) wakes.add(outcome.sessionId);
    const finishedGroups = new Set(completed.map(o => o.watch.groupId));
    await Promise.all(outcomes.map(async outcome => {
      if (outcome.action !== 'progress' || finishedGroups.has(outcome.watch.groupId)) return;
      try {
        const session = await repo.getSession(outcome.watch.sessionId);
        if (session && session.status !== 'DONE')
          await gitlab.createIssueNote(session.hubProjectId, session.hubIssueIid,
            `✅ ${outcome.watch.resultSummary}，尚余 ${outcome.remainingCount} 项待完成。`);
      } catch (error) {
        logError('watch-progress', error);
      }
    }));
    return wakes;
  }

  private async wakeSessions(wakes: Set<string>) {
    await Promise.all([...wakes].map(id => this.wake(id).catch(error => logError('watch-wake', error))));
  }

  async registerWatches(ctx: Pick<ExtensionToolContext, 'session'>, request: z.input<typeof requestSchema>) {
    const { repo, gitlab, config } = this.options;
    const input = requestSchema.parse(request);
    const targets = await Promise.all((input.targets ?? [targetSchema.parse(input)]).map(t => normalizeWatchTarget(t, gitlab)));
    const before = await Promise.all(targets.map(t => this.checkWatchLiveState(t)));
    const results = before.filter((s): s is string => s !== null);
    if (input.wait_mode === 'all' ? results.length === targets.length : results.length > 0) {
      const active = await repo.listSessionWatches(ctx.session.id, true);
      return { alreadySatisfied: true, results, supersededCount: 0, activeWatchCount: active.length };
    }

    const groupId = targets.length > 1 ? randomUUID() : null;
    const now = Date.now();
    const expiresAt = new Date(now + input.timeout_hours * 3600_000);
    if (!(expiresAt.getUTCFullYear() <= 9999)) throw Error('timeout_hours exceeds the supported date range');
    const { rows, supersededCount } = await repo.createSessionWatches(targets.map(({ projectPath: _path, ...target }) => ({
      ...target, groupId, waitMode: input.wait_mode, sessionId: ctx.session.id, reason: redactGitUrl(input.reason, this.secrets),
      nextCheckAt: target.watchKind === 'webhook' ? null : new Date(now + Math.min(60_000, Math.max(15_000, config.watchdogIntervalMs || 60_000))), expiresAt,
    })));
    // Preserve pre-satisfied members of an all group even if their live state changes during registration.
    const after = await Promise.all(rows.map((w, i) => before[i] ?? this.checkWatchLiveState(w).catch(error => {
      logError('watch-post-check', error);
      return null;
    })));
    await this.wakeSessions(await this.resolve(rows.flatMap((w, i) => after[i] ? [{ watchId: w.id, eventKey: 'register', resultSummary: after[i]! }] : [])));
    const publicUrl = config.detentPublicUrl;
    const warnings = publicUrl ? await Promise.all([...new Set(targets.map(t => t.targetProjectId))].map(project =>
      inspectWebhookCoverage(gitlab, publicUrl, project, targets.filter(t => t.targetProjectId === project)))) : [];
    const paths = new Map(rows.map((w, i) => [w.id, targets[i].projectPath]));
    const active = await repo.listSessionWatches(ctx.session.id, true);
    const watches = active.filter(w => paths.has(w.id))
      .map(w => ({ ...w, projectPath: paths.get(w.id) }));
    return { watching: watches.length > 0, groupId, watches, supersededCount, activeWatchCount: active.length, webhookWarnings: warnings.filter(Boolean),
      nextAction: watches.length ? '已登记监听，请结束本轮等待自动唤醒。' : '本次登记已无待决监听。' };
  }

  async handleNormalizedEvent(event: NormalizedGitLabEvent) {
    const project = event.project.id;
    if (!project) return new Set<string>();
    if (event.kind === 'merge_request' && event.mr && (event.action === 'merge' || event.action === 'close'))
      await this.syncMr(project, event.mr.iid, event.action === 'merge' ? 'merged' : 'closed',
        event.mr.mergeCommitSha ?? event.sha ?? null, event.actor?.username);

    const { repo, gitlab } = this.options;
    const kinds: WatchKind[] = ['webhook'];
    switch (event.kind) {
      case 'issue': case 'merge_request': case 'deployment': case 'pipeline': kinds.push(event.kind); break;
      case 'tag_push': kinds.push('tag'); break;
      case 'note':
        if (event.issue) kinds.push('issue');
        if (event.mr) kinds.push('merge_request');
    }
    const watches = (await Promise.all(kinds.map(k => repo.listProjectPendingWatches(project, k)))).flat();
    const matches: WatchMatchResolution[] = [];
    let permitted: boolean | undefined;
    let approved: boolean | undefined;
    for (const watch of watches) {
      const state = eventState(watch, event);
      if (!state) continue;
      if (watch.watchKind === 'merge_request' && state === 'approved') {
        approved ??= Boolean(await this.checkWatchLiveState({ ...watch, targetStates: ['approved'] }));
        if (!approved) continue;
      }
      if (event.kind === 'note' || state === 'commented' || (watch.watchKind === 'webhook' &&
          (event.actor?.id || event.actor?.username || !isCiStatusEvent(event.kind)))) {
        if (!event.actor?.id || (event.isBotActor ?? gitlab.isBotUser(event.actor.id, event.actor.username))) continue;
        permitted ??= await gitlab.hasApprovalPermission(project, event.actor.id);
        if (!permitted) continue;
      }
      const resource = `${watch.watchKind} ${event.project.path ?? project}/${watch.resourceIid ?? watch.refName}`;
      const summary = [resource, event.summary, state, event.mr?.mergeCommitSha ?? event.sha].filter(Boolean).join(' · ');
      matches.push({ watchId: watch.id, eventKey: event.eventId, resultSummary: redactGitUrl(summary, this.secrets) });
    }
    await this.wakeSessions(await this.resolve(matches));
    const matched = new Set(matches.map(match => match.watchId));
    return new Set(watches.filter(watch => matched.has(watch.id)).map(watch => watch.sessionId));
  }

  async reconcileDueWatches(trackWake?: (work: Promise<void>) => void) {
    const { repo } = this.options;
    const expired = await repo.expireOverdueWatches();
    const wakes = new Set(expired.map(w => w.sessionId));
    const due = await repo.listDueWatches();
    const matches: WatchMatchResolution[] = [];
    // Each worker takes its next watch only after finishing the previous REST check.
    const queue = due.values();
    const worker = async () => {
      for (const w of queue) {
        const summary = await this.checkWatchLiveState(w).catch(error => { logError('watch-reconcile', error); return null; });
        if (summary) matches.push({ watchId: w.id, eventKey: 'reconcile', resultSummary: summary });
        else {
          const age = Date.now() - w.createdAt.getTime();
          let seconds = 300;
          if (age < 600_000) seconds = 60;
          else if (age < 3600_000) seconds = 120;
          await repo.advanceWatchCheck(w.id, new Date(Date.now() + seconds * 1000))
            .catch(error => logError('watch-advance', error));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, due.length) }, worker));
    await this.resolve(matches, wakes);
    const work = this.wakeSessions(wakes);
    if (trackWake) trackWake(work);
    else await work;
  }
}

function watchPath({ watchKind, resourceIid, refName }: SessionWatchRow) {
  const ref = encodeURIComponent(refName ?? '');
  switch (watchKind) {
    case 'merge_request': return '/-/merge_requests/' + resourceIid;
    case 'issue': return '/-/issues/' + resourceIid;
    case 'pipeline': return '/-/pipelines' + (resourceIid ? '/' + resourceIid : '?ref=' + ref);
    case 'tag': return '/-/tags' + (refName?.endsWith('*') ? '' : '/' + ref);
    case 'deployment': return '/-/environments';
    case 'webhook': return '';
  }
}

export async function renderPendingWatches(
  watches: SessionWatchRow[],
  gitlab: Pick<GitLabClient, 'getProject'>,
  baseUrl: string,
  secrets: readonly string[],
) {
  if (!watches.length) return '';
  const projects = new Map(await Promise.all([...new Set(watches.map(w => w.targetProjectId))].map(async id => {
    try { return [id, await gitlab.getProject(id)] as const; }
    catch (error) { logError('status-watch-project', error, secrets, 'project=' + id); return [id, undefined] as const; }
  })));
  return '待决事件监听\n' + watches.map(w => {
    const project = projects.get(w.targetProjectId);
    const label = [project?.path_with_namespace ?? '项目 ' + w.targetProjectId,
      w.resourceIid && '#' + w.resourceIid, w.refName].filter(Boolean).join(' · ');
    const base = project && (project.web_url ?? baseUrl.replace(/\/$/, '') + '/' + project.path_with_namespace);
    const resource = base ? '[' + escapeTableCell(label) + '](<' + base + watchPath(w) + '>)' : escapeTableCell(label);
    return `- ${w.watchKind} ${resource} → ${escapeTableCell(w.targetStates.join(', '))} · ${escapeTableCell(w.reason)}`;
  }).join('\n');
}

export function createWatchTools(engine: WatchEngine) {
  return [
    defineExtensionTool({
      name: 'detent_watch', askInManualMode: true, policy: 'readonly', description: '等待一个 GitLab 目标或一组 targets。填写 reason 说明唤醒后要做什么。',
      schema: requestSchema.shape, execute: (input, ctx) => engine.registerWatches(ctx, input),
    }),
    defineExtensionTool({
      name: 'detent_unwatch', askInManualMode: true, policy: 'readonly', description: '按 watch_id、group_id 或 all 取消本会话的未决监听。',
      schema: { watch_id: z.string().uuid().optional(), group_id: z.string().uuid().optional(), all: z.literal(true).optional() },
      async execute({ watch_id, group_id, all }, ctx) {
        return { canceled: await ctx.repo.cancelSessionWatches(ctx.session.id, { watchId: watch_id, groupId: group_id, all }) };
      },
    }),
  ];
}

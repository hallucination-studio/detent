import type { AgentRunner } from '../agent/runner.js';
import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type { DetentExtensions, InteractionAction, InteractionResolution } from '../extensions.js';
import type { GitLabClient, LiveMr, MergeRequestDiscussion } from '../gitlab/client.js';
import { logError } from '../gitlab/redact.js';
import type { IssueSessionRow, MrWorkflowRunRow, ParsedUserIntent } from '../types.js';
import { EphemeralSandbox } from '../workspace/ephemeral-sandbox.js';
import { hasHubUserRole, formatUserMentions, loadHubUsers, resolveUserRefs, type HubUsersDirectory } from '../workflows/hub-users.js';
import { MrChecks } from '../workflows/mr-checks.js';
import { hasUnsafeMergePaths, loadMrWorkflow, shouldRunMrWorkflow, type MrWorkflowConfig } from '../workflows/mr-workflows.js';
import { InteractionGateway } from './interaction-gateway.js';
import { createMrChannel } from './channel.js';
import { TurnRuntime, type Active } from './turn-runtime.js';

type Actor = { id?: number; username: string; bot?: boolean };
type Override = MrWorkflowRunRow['autoMergeOverride'];
type Context = Awaited<ReturnType<MrAutoMerge['context']>>;

function eligible(ctx: Context, override: Override) {
  return shouldRunMrWorkflow({ ...ctx.workflow, sourceBranch: ctx.mr.source_branch, targetBranch: ctx.mr.target_branch,
    draft: !!ctx.mr.draft, labels: ctx.mr.labels ?? [], override });
}

function production(ctx: Context, diffs: readonly { old_path: string; new_path: string }[]) {
  return hasUnsafeMergePaths(diffs) || [ctx.workflow.config.environment, ctx.mr.target_branch].some(v => /^(prod|production)$/i.test(v ?? ''));
}

function checksPassed(run: MrWorkflowRunRow, config: MrWorkflowConfig, threads: MergeRequestDiscussion[]) {
  const blocked = new Set(run.blockingDiscussionIds);
  if (threads.some(t => t.notes.some(n => n.resolvable && !n.resolved)) || !['PASSED', 'SKIPPED'].includes(run.stepsStatus)) return false;
  if (run.ocrStatus === 'ERROR') return false;
  if (!config.ocr.enabled || ['PASSED', 'WAIVED'].includes(run.ocrStatus)) return true;
  if (run.ocrStatus !== 'BLOCKED' || !blocked.size || blocked.size < run.ocrBlockingCount) return false;
  const resolved = new Set(threads.filter(t => t.notes.some(n => n.resolvable) &&
    t.notes.every(n => !n.resolvable || n.resolved)).map(t => t.id));
  return [...blocked].every(id => resolved.has(id));
}

function liveGates(ctx: Context, row: MrWorkflowRunRow) {
  const { mr, workflow } = ctx;
  if (!['BLOCKED', 'READY'].includes(row.status) || mr.sha !== row.headSha || mr.state !== 'opened' || mr.has_conflicts || !eligible(ctx, row.autoMergeOverride).autoMerge) return false;
  const pipeline = mr.head_pipeline;
  const ci = workflow.config.gitlabCi;
  return ci === 'skip' || (ci === 'if_present' && !pipeline) ||
    (pipeline?.status === 'success' && (!pipeline.sha || pipeline.sha === mr.sha));
}

function formatMerge(mr: LiveMr, run: MrWorkflowRunRow, config: MrWorkflowConfig, files: string[], commits: string[]) {
  const marker = '<!-- detent:mr-summary -->';
  const details = '<details><summary>原始 MR 描述</summary>\n\n';
  let original = mr.description ?? '';
  if (original.startsWith(marker + '\n') && original.includes(details) && original.endsWith('\n\n</details>'))
    original = original.slice(original.indexOf(details) + details.length, -'\n\n</details>'.length);
  const refs = [...new Set(original.match(/(?<![\w./-])(?:(?:closes|fixes|resolves)\s+)?(?:https?:\/\/[^\s<>()[\]]+?\/(?:-\/)?issues\/\d+|(?:[\w.-]+\/)*[\w.-]*#\d+)/gi) ?? [])];
  const title = mr.title.replace(/\s+/g, ' ').trim();
  const summary = [title, commits.map(c => '- ' + c.replace(/\s+/g, ' ').trim()).join('\n')].filter(Boolean).join('\n\n');
  const ci = config.gitlabCi === 'skip' ? 'SKIPPED' : mr.head_pipeline?.status ?? '未配置';
  const ocr = run.ocrStatus === 'BLOCKED' ? '讨论已解决' : run.ocrStatus;
  const references = refs.length ? '\n\n关联 Issue\n' + refs.join('\n') : '';
  return {
    description: [marker, '## 变更摘要\n' + summary, '## 变更文件\n' + files.map(f => '- ' + f).join('\n'),
      `## 验证\n✅ CI · ${ci}　✅ OCR · ${ocr}　✅ Workflow · ${run.stepsStatus}` + references, details + original + '\n\n</details>'].join('\n\n'),
    message: summary + references,
  };
}

export class MrAutoMerge extends TurnRuntime {
  private checks: MrChecks;
  constructor(config: AppConfig, repo: DetentRepository, private gitlab: GitLabClient, runner: AgentRunner,
    private guard?: DetentExtensions['canAutoMergeMr'], gateway = new InteractionGateway(config, repo)) {
    super(config, repo, gateway);
    this.checks = new MrChecks(new EphemeralSandbox(config, repo, gitlab), gitlab, runner, gateway);
  }

  private async context(projectId: number, iid: number) {
    const hub = [this.gitlab, this.config.gitlabHubProjectId, this.config.gitlabHubDefaultBranch] as const;
    const [project, mr] = await Promise.all([this.gitlab.getProject(projectId), this.gitlab.getMergeRequest(projectId, iid)]);
    const [workflow, users] = await Promise.all([loadMrWorkflow(...hub, project.path_with_namespace), loadHubUsers(...hub)]);
    return { mr, project, workflow, usersInvalid: users.invalid, directory: users.directory };
  }

  async handleMrChange(project: number, iid: number, explicit?: 'enabled', forceRerun = false) {
    const [ctx, latest] = await Promise.all([this.context(project, iid), this.repo.getLatestMrWorkflowRun(project, iid)]);
    const override = explicit ?? latest?.autoMergeOverride ?? null;
    if (!ctx.mr.sha || ctx.mr.state !== 'opened' || (explicit === undefined && !eligible(ctx, override).run)) return;
    const session = await this.repo.getOrCreateMrSession(project, iid, ctx.mr.title);
    await this.withLease(session, async (s, active) => {
      // Queued and out-of-order events act only on the current head. Refresh overrides after taking the lease.
      const [live, current] = await Promise.all([this.gitlab.getMergeRequest(project, iid), this.repo.getLatestMrWorkflowRun(project, iid)]);
      if (!live.sha || live.state !== 'opened' || live.sha !== ctx.mr.sha) return;
      const effective = explicit ?? current?.autoMergeOverride ?? null;
      const match = eligible({ ...ctx, mr: live }, effective);
      if (!match.run && explicit === undefined) return;
      const run = await this.repo.upsertMrWorkflowRun({ targetProjectId: project, mrIid: iid, headSha: live.sha, autoMergeOverride: effective });
      if (current && current.headSha !== live.sha && ['READY','BLOCKED','PENDING','RUNNING'].includes(current.status))
        await this.finishCards(current, ctx.project.path_with_namespace, { status: 'superseded', source: 'GitLab' });
      if (!match.run) return;
      if (run.status === 'RUNNING' && session.lockedByPod) {
        // All review work owns this lease. A RUNNING row surviving its owner is interrupted.
        await this.repo.updateMrWorkflowRun(run.id, { status: 'FAILED', stepsStatus: 'FAILED', stepsSummary: '工作流租约已中断，请重试。' });
        return;
      }
      const retryChecks = forceRerun || (explicit === 'enabled' && (run.ocrStatus === 'ERROR' || run.stepsStatus === 'FAILED'));
      if (['RUNNING', 'MERGED', 'SUPERSEDED'].includes(run.status) || (['READY', 'BLOCKED'].includes(run.status) && !retryChecks)) return;
      await this.executeChecks(run, { ...ctx, mr: live }, s, active);
    });
    await this.evaluateAndMaybeMerge(project, iid, ctx.mr.sha);
  }

  private async executeChecks(run: MrWorkflowRunRow, ctx: Context, session: IssueSessionRow, active: Active) {
    // This lease may be the first use of an unassigned MR session. There is no agent turn for the watchdog to resume.
    if (session.status === 'CODING' && !session.agentSessionId && !session.activeNoteId)
      await this.repo.updateSessionState(session.id, { status: 'IDLE' });
    await this.repo.updateMrWorkflowRun(run.id, { status: 'RUNNING', stepsStatus: 'PENDING', ocrStatus: 'PENDING', ocrWaivedBy: null });
    try {
      await this.checks.execute(run, ctx.mr, ctx.project, ctx.workflow.config, ctx.directory, session, active.controller);
      active.controller.signal.throwIfAborted();
      const finished = await this.repo.getMrWorkflowRunBySha(run.targetProjectId, run.mrIid, run.headSha);
      if (!finished) throw Error('MR workflow run disappeared');
      if (finished.status === 'SUPERSEDED') return;
      const diffs = await this.gitlab.listMergeRequestDiffs(run.targetProjectId, run.mrIid);
      const isProd = production(ctx, diffs);
      const blocked = finished.stepsStatus === 'FAILED' || ['ERROR', 'BLOCKED'].includes(finished.ocrStatus);
      await this.repo.updateMrWorkflowRun(run.id, { status: blocked ? 'BLOCKED' : 'READY', isProd });
      const channel = createMrChannel(this.gitlab, run.targetProjectId, run.mrIid);
      const audience = formatUserMentions([...(ctx.mr.author ? [{ gitlab: ctx.mr.author }] : []),
        ...resolveUserRefs(ctx.directory, ctx.workflow.config.notifyUsers).users]);
      const summaryBody = [finished.ocrSummary, finished.stepsSummary, finished.stepsStatus === 'FAILED' && audience].filter(Boolean).join('\n');
      try {
        if (finished.autoMergeOverride !== 'disabled') {
          const refs = ctx.workflow.config.approvers;
          await this.gateway.openMr({ ...finished, isProd }, ctx.project.path_with_namespace, {
            title: ctx.mr.title, badge: run.headSha, severity: blocked ? 'warning' : 'info',
            body: summaryBody, approverHint: formatUserMentions(resolveUserRefs(ctx.directory, refs).users) || undefined,
            recipientRefs: refs, url: { label: 'GitLab MR', href: ctx.mr.web_url },
          }, channel);
        } else if (blocked && summaryBody) {
          await this.gateway.notify(this.gitlab, { eventId: run.id + '/summary', category: 'alert', target: 'resource',
            projectId: run.targetProjectId, mrIid: run.mrIid, projectPath: ctx.project.path_with_namespace,
            spec: { title: ctx.mr.title, body: summaryBody, recipientRefs: ctx.workflow.config.notifyUsers } });
        }
      } catch (error) {
        logError('mr-workflow-publish', error, this.secrets);
      }
    } catch (error) {
      const message = logError('mr-workflow', error, this.secrets);
      if (!active.ownsLease) throw error;
      await this.repo.updateMrWorkflowRun(run.id, { status: 'FAILED', stepsStatus: 'FAILED', stepsSummary: message });
      await this.gateway.notify(this.gitlab, { eventId: run.id + '/failed', category: 'alert', target: 'resource',
        projectId: run.targetProjectId, mrIid: run.mrIid, projectPath: ctx.project.path_with_namespace, spec: { title: 'MR 工作流执行失败 · ' + message } });
    }
  }

  private async authorized(project: number, actor: Actor, refs: string[], directory: HubUsersDirectory) {
    if (actor.bot || this.gitlab.isBotUser(actor.id, actor.username)) return false;
    if (refs.length && !resolveUserRefs(directory, refs).users.some(u => u.gitlab.username.toLowerCase() === actor.username.toLowerCase())) return false;
    const user = await this.gitlab.findHumanUser(actor.username);
    return !!user && !user.bot && (actor.id === undefined || actor.id === user.id) && this.gitlab.hasApprovalPermission(project, user.id);
  }

  async handleCommand(project: number, iid: number, intent: ParsedUserIntent, expectedSha?: string) {
    const actor = { id: intent.userId, username: intent.username };
    if (intent.type === 'AUTO_MERGE' || intent.type === 'AUTO_MERGE_CANCEL') {
      if (this.gitlab.isBotUser(actor.id, actor.username) || !await this.gitlab.hasApprovalPermission(project, actor.id)) return;
      if (intent.type === 'AUTO_MERGE') return this.handleMrChange(project, iid, 'enabled');
      await this.cancel(project, iid);
      return;
    }
    const sha = expectedSha ?? (await this.gitlab.getMergeRequest(project, iid)).sha;
    if (!sha) return;
    let action: 'waive_ocr' | 'approve' | 'reject';
    switch (intent.type) {
      case 'WAIVE_OCR': action = 'waive_ocr'; break;
      case 'APPROVE': action = 'approve'; break;
      default: action = 'reject';
    }
    await this.vote(project, iid, sha, actor, { action, source: 'GitLab', comment: intent.comment });
  }

  async vote(project: number, iid: number, sha: string, actor: Actor,
    action: Pick<InteractionAction, 'action' | 'source' | 'comment' | 'policy'>) {
    const session = await this.repo.getSessionByMr(project, iid);
    if (!session) return { ok: false, message: 'MR 工作流不存在' };
    let outcome = { ok: false, message: 'MR 已失效或工作流已关闭' };
    await this.withLease(session, async (_, active) => {
      const [ctx, row] = await Promise.all([this.context(project, iid), this.repo.getMrWorkflowRunBySha(project, iid, sha)]);
      if (!row || !['READY', 'BLOCKED'].includes(row.status) || ctx.mr.state !== 'opened' || ctx.mr.sha !== sha ||
          !eligible(ctx, row.autoMergeOverride).run) return;
      if (ctx.usersInvalid || !await this.authorized(project, actor, ctx.workflow.config.approvers, ctx.directory)) {
        outcome.message = '无 MR 审批权限';
        return;
      }
      const resolve = (status: InteractionResolution['status']) => this.finishCards(row, ctx.project.path_with_namespace,
        { status, source: action.source, actorUsername: actor.username, comment: action.comment });
      if (action.action === 'waive_ocr') {
        if (row.ocrStatus !== 'BLOCKED') { outcome.message = '当前 OCR 状态不可豁免'; return; }
        const threads = await this.gitlab.listMergeRequestDiscussions(project, iid);
        const ownThreads = threads.filter(t => row.blockingDiscussionIds.includes(t.id) &&
          t.notes.some(n => n.resolvable && !n.resolved) && t.notes.every(n => n.system || this.gitlab.isBotUser(n.author?.id, n.author?.username)));
        await Promise.all(ownThreads.map(t => this.gitlab.resolveMergeRequestDiscussion(project, iid, t.id)));
        await this.repo.updateMrWorkflowRun(row.id, { ocrStatus: 'WAIVED', ocrWaivedBy: actor.username });
        await resolve('waived');
      } else if (action.action === 'reject') {
        // Native GitLab unapproval withdraws only the actor's own vote.
        if (!action.comment && row.approvedBy?.toLowerCase() !== actor.username.toLowerCase()) return;
        await this.repo.updateMrWorkflowRun(row.id, { approvedBy: null, ...(action.comment && { autoMergeOverride: 'disabled' as const }) });
        await resolve('rejected');
        outcome = { ok: true, message: '已拒绝' };
        return;
      } else if (action.action === 'merge') {
        const message = await this.merge(project, iid, sha, ctx, row, active, { actor, ...action });
        outcome = { ok: !message, message: message ?? '已合并' };
        return;
      } else {
        await this.repo.updateMrWorkflowRun(row.id, { approvedBy: actor.username });
        await resolve('approved');
      }
      const current = await this.repo.getMrWorkflowRunBySha(project, iid, sha);
      if (current) await this.merge(project, iid, sha, ctx, current, active);
      outcome = { ok: true, message: '已处理' };
    });
    return outcome;
  }

  private async finishCards(row: MrWorkflowRunRow, projectPath: string, resolution: InteractionResolution) {
    const channel = createMrChannel(this.gitlab, row.targetProjectId, row.mrIid);
    await this.gateway.resolveMr(row, projectPath, resolution, channel);
  }

  private async cancel(project: number, iid: number) {
    const mr = await this.gitlab.getMergeRequest(project, iid);
    if (mr.state !== 'opened' || !mr.sha) return;
    const run = await this.repo.getMrWorkflowRunBySha(project, iid, mr.sha);
    if (run?.status === 'RUNNING') {
      // The review holds the lease. Record cancellation before it can enter the merge gate.
      await this.repo.updateMrWorkflowRun(run.id, { autoMergeOverride: 'disabled' });
    } else {
      const session = await this.repo.getOrCreateMrSession(project, iid, mr.title);
      await this.withLease(session, async () => {
        const live = await this.gitlab.getMergeRequest(project, iid);
        if (live.state === 'opened' && live.sha) await this.repo.upsertMrWorkflowRun({
          targetProjectId: project, mrIid: iid, headSha: live.sha, autoMergeOverride: 'disabled',
        });
      });
    }
    if (run) await this.finishCards(run, (await this.gitlab.getProject(project)).path_with_namespace,
      { status: 'expired', source: 'GitLab', comment: '已取消此 MR 的自动合并。' });
  }

  private async approved(run: MrWorkflowRunRow, ctx: Context) {
    const config = ctx.workflow.config;
    if (config.approvalMode === 'auto') return true;
    const check = (actor: Actor) => this.authorized(run.targetProjectId, actor, config.approvers, ctx.directory);
    if (run.approvedBy && await check({ username: run.approvedBy })) return true;
    const approvals = await this.gitlab.getMergeRequestApprovals(run.targetProjectId, run.mrIid);
    return (await Promise.all((approvals?.approved_by ?? []).map(({ user }) => check(user)))).some(Boolean);
  }

  async onPipelineSuccess(project: number, iid: number, sha?: string) {
    const latest = await this.repo.getLatestMrWorkflowRun(project, iid);
    if (!latest || latest.autoMergeOverride === 'disabled') return;
    if (!sha || latest.headSha === sha) return this.evaluateAndMaybeMerge(project, iid, latest.headSha);
    // A bot's own repair push is filtered at webhook ingress. Its new pipeline can arrive first.
    if (!['RUNNING', 'READY', 'BLOCKED', 'SUPERSEDED'].includes(latest.status)) return;
    const live = await this.gitlab.getMergeRequest(project, iid);
    if (live.sha === sha && live.state === 'opened') await this.handleMrChange(project, iid);
  }

  async evaluateAndMaybeMerge(project: number, iid: number, sha: string) {
    const run = await this.repo.getMrWorkflowRunBySha(project, iid, sha);
    if (!run || !['BLOCKED', 'READY'].includes(run.status) || run.autoMergeOverride === 'disabled') return;
    const session = await this.repo.getSessionByMr(project, iid);
    if (!session) return;
    await this.withLease(session, async (_, active) => {
      const [ctx, row] = await Promise.all([this.context(project, iid), this.repo.getMrWorkflowRunBySha(project, iid, sha)]);
      if (row) await this.merge(project, iid, sha, ctx, row, active);
    });
  }

  private async merge(project: number, iid: number, sha: string, ctx: Context, row: MrWorkflowRunRow, active: Active,
    proxy?: { actor: Actor; policy?: InteractionAction['policy']; source: string; comment?: string }) {
    const { mr, workflow } = ctx;
    if (mr.sha !== sha || !['READY', 'BLOCKED'].includes(row.status)) return 'MR head SHA 或状态已变更';
    if (mr.state === 'merged') {
      await this.repo.updateMrWorkflowRun(row.id, { status: 'MERGED', mergedSha: mr.merge_commit_sha ?? mr.squash_commit_sha ?? sha });
      await this.finishCards(row, ctx.project.path_with_namespace, { status: 'merged', source: 'GitLab', actorUsername: mr.merge_user?.username });
      return 'MR 已合并';
    }
    if (!liveGates(ctx, row)) return 'MR 状态、冲突、工作流策略或 CI 未通过';
    const config = workflow.config;
    if (!checksPassed(row, config, await this.gitlab.listMergeRequestDiscussions(project, iid))) return 'OCR、自定义步骤或讨论串未通过';
    if (!proxy && !await this.approved(row, ctx)) return '等待审批';
    const diffs = await this.gitlab.listMergeRequestDiffs(project, iid);
    const complete = diffs.length > 0 && diffs.every(d => d.old_path && d.new_path) &&
      (mr.changes_count == null || (/^\d+$/.test(mr.changes_count) && Number(mr.changes_count) === diffs.length));
    const isProd = production(ctx, diffs);
    let reason: string | undefined;
    if (!complete) reason = '无法核验完整的 MR 文件清单';
    else if (isProd && (!proxy || proxy.policy?.allowProdProxyMerge === false)) reason = '生产 MR 需要显式授权或在 GitLab 合并';
    else if (isProd && !hasHubUserRole(ctx.directory, proxy!.actor.username, 'prod_approver')) reason = '需要生产审批人授权';
    else if (isProd && mr.head_pipeline?.status !== 'success') reason = '生产 MR 需要成功的 CI';
    else {
      const guard = await this.guard?.({ projectId: project, projectPath: ctx.project.path_with_namespace, mrIid: iid,
        sourceBranch: mr.source_branch, targetBranch: mr.target_branch, diffs });
      if (guard && !guard.ok) reason = guard.reason;
    }
    if (reason) {
      if (!proxy && row.status !== 'BLOCKED') {
        await this.repo.updateMrWorkflowRun(row.id, { status: 'BLOCKED' });
        await this.gateway.notify(this.gitlab, { eventId: row.id + '/blocked', category: 'alert', target: 'resource',
          projectId: project, mrIid: iid, projectPath: ctx.project.path_with_namespace, spec: { title: '自动合并已阻止 · ' + reason } });
      } else if (!proxy && !isProd && complete) {
        await this.gateway.notify(this.gitlab, { eventId: row.id + '/guard', category: 'alert', target: 'resource', projectId: project,
          mrIid: iid, spec: { title: '自动合并已阻止 · ' + reason } });
      }
      return reason;
    }
    const { rewriteDescription, squash, removeSourceBranch } = config.merge;
    const commits = rewriteDescription || squash ? await this.gitlab.listMergeRequestCommits(project, iid) : [];
    const [live, current, freshDiscussions] = await Promise.all([
      this.gitlab.getMergeRequest(project, iid),
      this.repo.getMrWorkflowRunBySha(project, iid, sha),
      this.gitlab.listMergeRequestDiscussions(project, iid),
    ]);
    if (!current || current.autoMergeOverride === 'disabled' || !liveGates({ ...ctx, mr: live }, current) ||
        live.target_branch !== mr.target_branch || live.source_branch !== mr.source_branch ||
        !checksPassed(current, config, freshDiscussions) || (isProd && (live.head_pipeline?.status !== 'success' ||
          live.head_pipeline.sha !== sha)) || (!proxy && !await this.approved(current, { ...ctx, mr: live }))) return '合并前复核未通过，SHA、CI 或审批状态已变更';
    const formatted = formatMerge(live, current, config, diffs.map(d => d.new_path), commits.map(c => c.title));
    active.controller.signal.throwIfAborted();
    if (rewriteDescription && formatted.description !== live.description)
      await this.gitlab.updateMergeRequest(project, iid, { description: formatted.description });
    active.controller.signal.throwIfAborted();
    const merged = await this.gitlab.mergeMergeRequest(project, iid, { sha, squash,
      should_remove_source_branch: removeSourceBranch, squash_commit_message: squash ? formatted.message : undefined });
    if (merged.state !== 'merged') throw Error('GitLab 未确认 MR 已合并');
    const mergedSha = merged.merge_commit_sha ?? merged.squash_commit_sha ?? merged.sha;
    if (proxy) {
      const links = await this.repo.findMergeRequest(project, iid);
      await Promise.all(links.map(link => this.repo.markMergeRequestMerged(link.id, mergedSha ?? sha, proxy.actor.username, link.worktreeId, link.sessionId, true)));
    }
    await this.repo.updateMrWorkflowRun(row.id, { status: 'MERGED', mergedSha, ...(proxy && { approvedBy: proxy.actor.username }) });
    await this.finishCards(row, ctx.project.path_with_namespace, { status: 'merged', actorUsername: proxy?.actor.username,
      source: proxy?.source ?? 'GitLab', comment: [isProd && '生产 MR 显式授权合并', sha, proxy?.comment].filter(Boolean).join(' · ') });
  }
}

import type { AgentRunner } from '../agent/runner.js';
import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type { DetentExtensions } from '../extensions.js';
import type { GitLabClient, LiveMr, MergeRequestDiscussion } from '../gitlab/client.js';
import { logError } from '../gitlab/redact.js';
import type { IssueSessionRow, MrWorkflowRunRow, ParsedUserIntent } from '../types.js';
import { EphemeralSandbox } from '../workspace/ephemeral-sandbox.js';
import { loadHubUsers, resolveUserRefs, type HubUsersDirectory } from '../workflows/hub-users.js';
import { MrChecks } from '../workflows/mr-checks.js';
import { loadMrWorkflow, shouldRunMrWorkflow, type MrWorkflowConfig } from '../workflows/mr-workflows.js';
import { TurnRuntime, type Active } from './turn-runtime.js';

type Actor = { id?: number; username: string; bot?: boolean };
type Override = MrWorkflowRunRow['autoMergeOverride'];
type Context = Awaited<ReturnType<MrAutoMerge['context']>>;

function eligible(ctx: Context, override: Override) {
  return shouldRunMrWorkflow({ ...ctx.workflow, sourceBranch: ctx.mr.source_branch, targetBranch: ctx.mr.target_branch,
    draft: !!ctx.mr.draft, labels: ctx.mr.labels ?? [], override });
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
    private guard?: DetentExtensions['canAutoMergeMr']) {
    super(config, repo);
    this.checks = new MrChecks(new EphemeralSandbox(config, repo, gitlab), gitlab, runner);
  }

  private async context(projectId: number, iid: number) {
    const hub = [this.gitlab, this.config.gitlabHubProjectId, this.config.gitlabHubDefaultBranch] as const;
    const [project, mr] = await Promise.all([this.gitlab.getProject(projectId), this.gitlab.getMergeRequest(projectId, iid)]);
    const [workflow, users] = await Promise.all([loadMrWorkflow(...hub, project.path_with_namespace), loadHubUsers(...hub)]);
    return { mr, project, workflow, directory: users.directory };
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
      const blocked = finished.stepsStatus === 'FAILED' || ['ERROR', 'BLOCKED'].includes(finished.ocrStatus);
      await this.repo.updateMrWorkflowRun(run.id, { status: blocked ? 'BLOCKED' : 'READY' });
    } catch (error) {
      const message = logError('mr-workflow', error, this.secrets);
      if (!active.ownsLease) throw error;
      await this.repo.updateMrWorkflowRun(run.id, { status: 'FAILED', stepsStatus: 'FAILED', stepsSummary: message });
      await this.gitlab.createMergeRequestNote(run.targetProjectId, run.mrIid, 'MR 工作流执行失败 · ' + message);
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
    const ctx = await this.context(project, iid);
    const { mr, workflow, directory } = ctx;
    if (!mr.sha || mr.state !== 'opened' || (expectedSha && mr.sha !== expectedSha)) return;
    const run = await this.repo.getMrWorkflowRunBySha(project, iid, mr.sha);
    if (!run || !eligible(ctx, run.autoMergeOverride).run) return;
    if (!await this.authorized(project, actor, workflow.config.approvers, directory)) return;
    const s = await this.repo.getOrCreateMrSession(project, iid, mr.title);
    await this.withLease(s, async () => {
      const current = await this.repo.getMrWorkflowRunBySha(project, iid, run.headSha);
      if (intent.type === 'WAIVE_OCR' && current?.ocrStatus === 'BLOCKED') {
        const threads = await this.gitlab.listMergeRequestDiscussions(project, iid);
        // GitLab can require all threads resolved. Waive only OCR threads without human follow-ups.
        const ownThreads = threads.filter(t => current.blockingDiscussionIds.includes(t.id) &&
          t.notes.some(n => n.resolvable && !n.resolved) && t.notes.every(n => n.system || this.gitlab.isBotUser(n.author?.id, n.author?.username)));
        await Promise.all(ownThreads.map(t => this.gitlab.resolveMergeRequestDiscussion(project, iid, t.id)));
        await this.repo.updateMrWorkflowRun(run.id, { ocrStatus: 'WAIVED', ocrWaivedBy: actor.username });
        await this.gitlab.createMergeRequestNote(project, iid, `@${actor.username} 已豁免 OCR · ${run.headSha}\n${intent.comment ?? ''}`);
      } else if (intent.type === 'APPROVE') await this.repo.updateMrWorkflowRun(run.id, { approvedBy: actor.username });
      else if (intent.type === 'REJECT' && current?.approvedBy?.toLowerCase() === actor.username.toLowerCase())
        await this.repo.updateMrWorkflowRun(run.id, { approvedBy: null });
    });
    await this.evaluateAndMaybeMerge(project, iid, mr.sha);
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
    await this.gitlab.createMergeRequestNote(project, iid, '已取消此 MR 的自动合并。');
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
      const { mr, workflow } = ctx;
      if (!row || mr.sha !== sha || !['READY', 'BLOCKED'].includes(row.status)) return;
      if (mr.state === 'merged') {
        await this.repo.updateMrWorkflowRun(row.id, { status: 'MERGED', mergedSha: mr.merge_commit_sha ?? mr.squash_commit_sha ?? sha });
        return;
      }
      if (!liveGates(ctx, row)) return;
      const config = workflow.config;
      if (!checksPassed(row, config, await this.gitlab.listMergeRequestDiscussions(project, iid)) || !await this.approved(row, ctx)) return;
      const diffs = await this.gitlab.listMergeRequestDiffs(project, iid);
      const complete = mr.changes_count == null || (/^\d+$/.test(mr.changes_count) && Number(mr.changes_count) === diffs.length);
      const guard = complete ? await this.guard?.({ projectId: project, projectPath: ctx.project.path_with_namespace, mrIid: iid,
        sourceBranch: mr.source_branch, targetBranch: mr.target_branch, diffs }) : { ok: false, reason: '无法核验完整的 MR 文件清单' };
      if (guard && !guard.ok) {
        const body = [row.ocrSummary, '自动合并已阻止 · ' + guard.reason].filter(Boolean).join('\n\n');
        if (row.summaryNoteId) await this.gitlab.updateMergeRequestNote(project, iid, row.summaryNoteId, body);
        else {
          const note = await this.gitlab.createMergeRequestNote(project, iid, body);
          await this.repo.updateMrWorkflowRun(row.id, { summaryNoteId: note.id });
        }
        await this.repo.updateMrWorkflowRun(row.id, { status: 'BLOCKED' });
        return;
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
          !checksPassed(current, config, freshDiscussions) || !await this.approved(current, { ...ctx, mr: live })) return;
      const formatted = formatMerge(live, current, config, diffs.map(d => d.new_path), commits.map(c => c.title));
      active.controller.signal.throwIfAborted();
      if (rewriteDescription && formatted.description !== live.description)
        await this.gitlab.updateMergeRequest(project, iid, { description: formatted.description });
      active.controller.signal.throwIfAborted();
      const merged = await this.gitlab.mergeMergeRequest(project, iid, { sha, squash,
        should_remove_source_branch: removeSourceBranch, squash_commit_message: squash ? formatted.message : undefined });
      if (merged.state !== 'merged') throw Error('GitLab 未确认 MR 已合并');
      const mergedSha = merged.merge_commit_sha ?? merged.squash_commit_sha ?? merged.sha;
      await this.repo.updateMrWorkflowRun(row.id, { status: 'MERGED', mergedSha });
      await this.gitlab.createMergeRequestNote(project, iid, '✅ 工作流验证通过，已合并 · ' + mergedSha);
    });
  }
}

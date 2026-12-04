import type { PromotionController } from './promotion-controller.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type { DecisionClient } from '../decision/jev-client.js';
import { InteractionGateway } from './interaction-gateway.js';
import { PermissionGate, type NativeToolGrant } from '../agent/permission-gate.js';
import { buildMrSystemPrompt, inlinePosition } from '../agent/prompts.js';
import type { AgentRunner } from '../agent/runner.js';
import { redactGitUrl, type GitLabClient, type LiveMr } from '../gitlab/client.js';
import { hasBotMention, parseNoteIntent, parseEmojiIntent } from '../gitlab/command-parser.js';
import { renderStatus, renderSummary, waitingToolGuidance } from '../gitlab/note-streamer.js';
import { actionableMr, normalizeGitLabEvent, type EventOf } from '../gitlab/webhook.js';
import { evaluateEventPolicy, loadHubEventPolicy, type HubEventOptions } from '../router/event-policy.js';
import type { ApprovalRequestRow, IssueSessionRow, NormalizedGitLabEvent, ParsedUserIntent, SessionInboxRow } from '../types.js';
import type { WorkspaceGitLab } from '../workspace/ephemeral-sandbox.js';
import { createWorkspaceTools } from '../workspace/mcp-tools.js';
import { createMrTools } from '../workspace/mr-tools.js';
import { createWatchTools, renderPendingWatches, type WatchEngine } from './watch-engine.js';
import { createMrChannel } from './channel.js';
import { approvedResultPrompt, formatInboxMessages, SessionBusy, TurnRuntime, type Active } from './turn-runtime.js';

type ApprovalResume = { grant?: NativeToolGrant; decision?: ApprovalRequestRow };
type Client = WorkspaceGitLab & Parameters<InteractionGateway['notify']>[0] & Pick<GitLabClient, 'createMergeRequestDiscussionNote' | 'updateMergeRequestNote' | 'updateMergeRequestDiscussionNote'> & Pick<GitLabClient,
  'getMergeRequest' | 'getBotIdentity' | 'isBotUser' | 'hasApprovalPermission' | 'getRepositoryFile' |
  'listOpenMergeRequestsByBranch' | 'listMergeRequestDiffs' | 'listMergeRequestDiscussions' | 'listOpenMergeRequests' | 'updateMergeRequest' | 'mergeMergeRequest'>;

export class MergeRequestOrchestrator extends TurnRuntime {
  private turns = new Set<Promise<void>>();
  constructor(config: AppConfig, repo: DetentRepository, private gitlab: Client, private runner: AgentRunner,
    private options: { decision?: DecisionClient; gateway?: InteractionGateway;
      watchEngine?: WatchEngine; promotion?: PromotionController;
      runHubEvent: (event: NormalizedGitLabEvent, body: string, label?: string, options?: HubEventOptions) => Promise<void> }) {
    super(config, repo, options.gateway);
  }
  private channel(s: IssueSessionRow, discussion?: string) {
    return createMrChannel(this.gitlab, s.hubProjectId, s.hubIssueIid, discussion);
  }
  private async finish(s: IssueSessionRow) {
    await this.expire(s, this.channel(s));
    await this.repo.expireSessionWatches(s.id);
    await this.archiveWorktrees(s.id);
    await this.repo.updateSessionState(s.id, { status: 'DONE' });
    s.status = 'DONE';
  }
  private async reopen(s: IssueSessionRow) {
    await this.withLease(s, async session => {
      if (session.status === 'DONE') await this.repo.updateSessionState(s.id, {
        status: 'IDLE', permissionMode: 'default', autoFixAttempts: 0, recoveryAttempts: 0,
      });
    });
  }
  private wake(s: IssueSessionRow, reason: 'inbox' | 'note' = 'inbox') {
    // The durable inbox outlives this task. Keep webhook lanes free for interrupts and approvals.
    const task = this.wakeSession(s, reason).catch(error => {
      if (!(error instanceof SessionBusy)) console.error(redactGitUrl(String(error), this.secrets));
    }).finally(() => this.turns.delete(task));
    this.turns.add(task);
  }
  async drain() {
    await Promise.all(this.turns);
  }
  async handleMergeRequestEvent(event: EventOf<'merge_request'>, eventId: string = randomUUID()) {
    const a = event.object_attributes;
    const project = a.target_project_id ?? event.project.id;
    if (!actionableMr(event, this.gitlab)) return;
    if (this.options.promotion && (await this.repo.findMergeRequest(project, a.iid)).some(r => r.promotion)) return;
    if (a.action === 'close' || a.action === 'merge') {
      const s = await this.repo.getSessionByMr(project, a.iid);
      if (s) {
        await this.stop(s);
        await this.withLease(s, async (session, active) => {
          await this.drainInbox(s.id, active);
          await this.finish(session);
        });
      }
      return;
    }
    if (event.user.id === undefined || !await this.gitlab.hasApprovalPermission(project, event.user.id)) return;
    await this.enqueueAssignedMr(project, a.iid, a.title ?? 'MR !' + a.iid, eventId, event.user);
  }
  async handleMrCreated(mr: Pick<LiveMr, 'target_project_id' | 'iid' | 'title'>, speaker?: { id?: number; username?: string }) {
    await this.enqueueAssignedMr(mr.target_project_id, mr.iid, mr.title, 'mr-created/' + mr.iid, speaker);
  }
  private async enqueueAssignedMr(project: number, iid: number, title: string, eventId: string, speaker?: { id?: number; username?: string }) {
    const s = await this.repo.getOrCreateMrSession(project, iid, title);
    if (s.status === 'DONE') {
      if ((await this.gitlab.getMergeRequest(project, iid)).state !== 'opened') return;
      await this.reopen(s);
    }
    const added = await this.repo.enqueueSessionInbox({ sessionId: s.id, sourceKind: 'merge_request', eventId,
      senderId: speaker?.id, senderUsername: speaker?.username, content: '请检查新分配的 MR，诊断流水线、评审意见与合并冲突，并处理需要修复的问题。' });
    if (added) this.wake(s);
  }
  async handleMergeRequestNote(event: EventOf<'note'>, eventId = 'note/' + event.object_attributes.id) {
    const a = event.object_attributes;
    const resource = event.merge_request;
    if (a.noteable_type !== 'MergeRequest' || !resource) return;
    const project = resource.target_project_id ?? event.project.id;
    if (a.system || (a.action && a.action !== 'create') || !await this.gitlab.hasApprovalPermission(project, event.user.id)) return;
    let s = await this.repo.getSessionByMr(project, resource.iid);
    const botUsername = this.gitlab.getBotIdentity()?.username;
    const intent = parseNoteIntent({ userId: event.user.id, username: event.user.username, noteBody: a.note,
      sessionStatus: s?.status ?? 'IDLE', botUsername });
    if (intent.type === 'MODE') return; // /mode is a Hub Issue command.
    const discussion = a.discussion_id ?? undefined;
    if (intent.type === 'STATUS') {
      if (s) await this.command(s, intent, discussion);
      return;
    }
    if (this.options.promotion && (await this.repo.findMergeRequest(project, resource.iid)).some(r => r.promotion)) {
      if (intent.type === 'HELP') {
        await createMrChannel(this.gitlab, project, resource.iid, discussion).createNote('这是分支晋级 MR。发送 /status 查看进度，直接回复确认卡的选项编号可继续处理。');
        return;
      }
      const card = s && await this.repo.getLatestPendingApproval(s.id);
      if (s && card?.toolName === 'promotion' && ['PROMPT', 'APPROVE'].includes(intent.type))
        await this.options.promotion.answer(s, intent, card);
      return;
    }
    if (resource.state !== 'opened') return;
    if (intent.type !== 'PROMPT' && intent.type !== 'HELP') {
      if (s && s.status !== 'DONE') {
        const pending = await this.repo.getLatestPendingApproval(s.id);
        if (!pending && (intent.type === 'APPROVE' || intent.type === 'REJECT')) return;
        if (s.autoFixAttempts) await this.repo.updateSessionState(s.id, { autoFixAttempts: 0 });
        await this.command(s, intent, discussion, pending);
      }
      return;
    }
    const mr = await this.gitlab.getMergeRequest(project, resource.iid);
    if (mr.state !== 'opened') return;
    if (intent.type === 'PROMPT' && s?.status === 'WAITING_TOOL') {
      const pending = await this.repo.getLatestPendingApproval(s.id);
      if (pending?.status === 'PENDING' && pending.approvalType === 'ASK_USER')
        await this.command(s, { ...intent, type: 'APPROVE', targetNoteId: pending.gitlabNoteId ?? undefined }, discussion, pending);
      else if (pending?.approvalType === 'TOOL_USE') await this.channel(s, discussion).createNote(waitingToolGuidance);
      return;
    }
    if (!mr.assignees?.some(a => this.gitlab.isBotUser(a.id, a.username)) && !hasBotMention(a.note, botUsername)) return;
    if (intent.type === 'HELP') {
      await createMrChannel(this.gitlab, project, mr.iid, discussion).createNote(
        '把打开的 MR 分配给 Bot，或在讨论串中提及 Bot。移出 Assignee 即可交回人工。\n\n' +
        '`/plan` 先审方案 · `/status` 查看进度 · `/abort` 中止 · `/reset` 重置 · `/help` 查看指令。审批卡上点 👍 批准或 👎 拒绝。',
      );
      return;
    }
    s ??= await this.repo.getOrCreateMrSession(project, mr.iid, mr.title);
    if (s.status === 'DONE') await this.reopen(s);
    const added = await this.repo.enqueueSessionInbox({ sessionId: s.id, eventId, sourceKind: 'note', discussionId: discussion,
      senderId: event.user.id, senderUsername: event.user.username, content: redactGitUrl(inlinePosition({ type: a.type, position: a.position ?? undefined }) +
        (intent.comment || a.note), this.secrets) });
    if (added) await this.repo.updateSessionState(s.id, { autoFixAttempts: 0 });
    this.wake(s, 'note');
  }
  async handleMergeRequestEmoji(event: EventOf<'emoji'>) {
    if (event.object_attributes.awardable_type !== 'Note') return;
    const project = event.merge_request?.target_project_id ?? event.project?.id ?? event.project_id;
    const a = event.object_attributes;
    const intent = parseEmojiIntent({ userId: event.user.id, username: event.user.username, emojiName: a.name,
      noteId: a.awardable_id, action: a.action });
    if (!intent || !await this.gitlab.hasApprovalPermission(project, event.user.id)) return;
    const iid = event.merge_request?.iid ?? event.note?.noteable_iid;
    const s = iid ? await this.repo.getSessionByMr(project, iid) : await this.repo.getMrSessionByApprovalNote(project, a.awardable_id);
    if (s && s.status !== 'DONE') await this.command(s, intent, event.note?.discussion_id ?? undefined);
  }
  voteOnApproval(s: IssueSessionRow, intent: ParsedUserIntent, pending: ApprovalRequestRow, discussion?: string) {
    if (pending.toolName === 'promotion' && this.options.promotion) return this.options.promotion.answer(s, intent, pending);
    return this.withPendingApproval(s, pending, async (session, active) => {
      if (!await this.gitlab.hasApprovalPermission(session.hubProjectId, intent.userId)) return false;
      return this.applyApproval(session, pending, intent, this.channel(s), active, (session, active, prompt, grant) =>
        this.run(session, active, prompt, discussion ? [discussion] : [], { grant }),
        (session, active, decision) => this.run(session, active, '', discussion ? [discussion] : [], { decision }));
    });
  }
  private async command(s: IssueSessionRow, intent: ParsedUserIntent, discussion?: string, approval?: ApprovalRequestRow | null) {
    let pending: ApprovalRequestRow | null | undefined;
    if (approval !== undefined) pending = approval;
    else if (intent.targetNoteId) pending = await this.repo.getApprovalByNoteId(s.id, intent.targetNoteId);
    else pending = await this.repo.getLatestPendingApproval(s.id);
    if (intent.type === 'STATUS') {
      const [trees, mrs, watches] = await Promise.all([
        this.repo.listActiveWorktrees(s.id), this.repo.listSessionMergeRequests(s.id), this.repo.listSessionWatches(s.id, true),
      ]);
      const summary = renderSummary(trees, mrs, { includeWorktrees: true });
      const pendingWatches = await renderPendingWatches(watches, this.gitlab, this.config.gitlabBaseUrl, this.secrets);
      await this.channel(s, discussion).createNote([renderStatus(s.status, pending), pendingWatches, summary].filter(Boolean).join('\n\n'));
    } else if (intent.type === 'APPROVE' || intent.type === 'REJECT') {
      if (pending) await this.voteOnApproval(s, intent, pending, discussion);
    } else if (['PLAN', 'ABORT', 'RESET'].includes(intent.type)) {
      if (intent.type !== 'PLAN') await this.stop(s);
      await this.withLease(s, async (session, active) => {
        if (session.status === 'DONE') return;
        active.speaker = intent.username;
        active.speakerIds = [intent.userId];
        await this.expire(session, this.channel(session));
        if (intent.type === 'ABORT' || intent.type === 'RESET') await this.repo.expireSessionWatches(session.id);
        if (intent.type === 'ABORT') {
          await this.drainInbox(s.id, active);
          await this.repo.updateSessionState(s.id, { status: 'IDLE' });
          await this.channel(s, discussion).createNote('本轮已中止。');
          return;
        }
        if (intent.type === 'RESET') {
          await this.repo.resetTranscript(s.id);
          session = (await this.repo.getSession(s.id))!;
        } else session.permissionMode = 'plan';
        await this.run(session, active, intent.comment || session.issueTitle, discussion ? [discussion] : []);
      });
    }
  }
  async wakeSession(candidate: IssueSessionRow, reason: 'inbox' | 'expired' | 'note') {
    if (candidate.sessionKind !== 'mr' || candidate.promotionDueAt) return;
    await this.withLease(candidate, async (s, active) => {
      if (s.promotionDueAt || s.status === 'DONE' || s.status === 'WAITING_TOOL' || (s.status === 'WAITING_PLAN' && reason !== 'note')) return;
      if (s.status === 'FAILED' && (await this.repo.findMergeRequest(s.hubProjectId, s.hubIssueIid)).some(r => r.promotion)) return;
      if (reason === 'expired' && !await this.recover(s, this.channel(s))) return;
      const items = await this.drainInbox(s.id, active, s.status === 'WAITING_PLAN' ? 'note' : undefined);
      if (!items.length && reason !== 'expired') return;
      if (s.status === 'WAITING_PLAN') await this.expire(s, this.channel(s));
      await this.run(s, active, formatInboxMessages(items, this.secrets) || '上轮执行中断，请检查已保存进度并继续。', threads(items));
    }, undefined, reason === 'expired' ? candidate.lockExpiresAt! : undefined);
  }
  private async run(s: IssueSessionRow, active: Active, prompt: string, discussions: string[], approval?: ApprovalResume) {
    for (;;) {
      await this.runTurn(s, active, prompt, discussions, approval);
      if (active.controller.signal.aborted || !['IDLE', 'WAITING_PLAN'].includes(s.status)) return;
      if (await this.repo.releaseIfInboxEmpty(s.id, active.owner)) {
        active.ownsLease = false;
        return;
      }
      const late = await this.drainInbox(s.id, active, s.status === 'WAITING_PLAN' ? 'note' : undefined);
      if (!late.length) return;
      if (s.status === 'WAITING_PLAN') await this.expire(s, this.channel(s));
      prompt = formatInboxMessages(late, this.secrets);
      discussions = threads(late);
      approval = undefined;
    }
  }
  private async runTurn(s: IssueSessionRow, active: Active, prompt: string, discussions: string[], approval?: ApprovalResume) {
    const channel = this.channel(s, discussions[0]);
    const secrets = this.secrets;
    const redact = (text: string) => redactGitUrl(text, secrets);
    const replyThreads = new Set(discussions);
    const replyToOtherThreads = (body: string) => Promise.all([...replyThreads]
      .filter(id => id !== discussions[0]).map(id => this.channel(s, id).createNote(redact(body))));
    let resource: LiveMr | undefined;
    await this.executeTurn(s, active, {
      gitlab: this.gitlab, runner: this.runner, channel, approvalChannel: this.channel(s),
      onPlanSubmitted: async plan => {
        await replyToOtherThreads(plan);
        await this.repo.updateSessionState(s.id, { recoveryAttempts: 0 });
      },
    }, async (start, controller) => {
      const mr = resource = await this.gitlab.getMergeRequest(s.hubProjectId, s.hubIssueIid);
      if (mr.state !== 'opened') return;
      const bot = this.gitlab.getBotIdentity();
      const readonly = mr.source_project_id !== mr.target_project_id &&
        !(bot && await this.gitlab.hasApprovalPermission(mr.source_project_id, bot.id, 30));
      const plan = s.permissionMode === 'plan';
      const takenOver = !s.activeNoteId && !(await this.repo.findMergeRequest(s.hubProjectId, mr.iid)).length;
      const footer = takenOver ? '\n\n> 💡 已接管此 MR · 发 `/plan` 可先审方案 · 发 `/help` 查看指令 · 移出 Assignee 即可交回人工' : '';
      const { host, sandbox, noteId, streamer, checkpoint, runAgent } = await start({ heading: '正在检查 MR…', footer });
      const tree = await host.ensureMrWorktree(sandbox, s.id, { sourceProjectId: mr.source_project_id, sourceBranch: mr.source_branch, targetBranch: mr.target_branch });
      const { workspaceRoot, agentHome } = sandbox;
      const gate = new PermissionGate({ session: s, config: this.config, repo: this.repo, controller, workspaceRoot, channel, gateway: this.gateway,
        decisionClient: this.options.decision, speakerAuthorized: () => this.speakerAuthorized(active, this.gitlab, s.hubProjectId),
        profile: { readonly }, getProject: this.gitlab.getProject.bind(this.gitlab), nativeGrant: approval?.grant, planDirectory: join(agentHome, '.agent', 'plans'),
        openPlan: plan => this.gateway.openPlan(s, plan, channel, noteId, streamer, workspaceRoot),
        extensionTools: [...createWorkspaceTools(host, sandbox, s.id, readonly || plan, { lockedWorktree: tree, mr }), ...createMrTools(this.gitlab, mr, host, sandbox, tree),
          ...(this.options.watchEngine ? createWatchTools(this.options.watchEngine) : [])],
        checkpoint });
      if (approval?.decision) {
        if (!await this.speakerAuthorized(active, this.gitlab, s.hubProjectId)) throw Error('当前审批权限已变更，请重新申请审批。');
        const result = await gate.executeApproved(approval.decision, sandbox.hubPermissions?.deny);
        prompt = approvedResultPrompt(approval.decision, result, secrets);
        await host.checkpoint(sandbox, s.id);
      }
      const pipeline = mr.head_pipeline ?? (await this.gitlab.listPipelines(s.hubProjectId, mr.iid))[0]
        ?? (await this.gitlab.listPipelines(mr.source_project_id, mr.source_branch))[0];
      const jobs = pipeline?.status === 'failed' ? await this.gitlab.getPipelineJobs(pipeline.project_id ?? mr.source_project_id, pipeline.id) : [];
      const targetProjectPath = tree.targetProjectId === mr.target_project_id ? tree.targetProjectPath
        : (await this.gitlab.getProject(mr.target_project_id)).path_with_namespace;
      const system = buildMrSystemPrompt(mr, tree, readonly, plan, pipeline, jobs.filter(j => j.status === 'failed').map(j => j.name),
        await this.gitlab.listMergeRequestDiscussions(s.hubProjectId, mr.iid), targetProjectPath);
      const { publish } = await runAgent({ prompt: redact(prompt), systemPrompt: redact(system), gate,
        drainInbox: async () => {
          const items = await this.drainInbox(s.id, active, undefined, true);
          for (const discussion of threads(items)) replyThreads.add(discussion);
          return items;
        } });
      await replyToOtherThreads(await publish());
      if (mr.state !== 'opened') return;
      s.status = 'IDLE';
      await this.repo.updateSessionState(s.id, { status: s.status, recoveryAttempts: 0 });
    });
    // Bot merge webhooks only settle watches. Finish this session under its own turn lease.
    if (resource && resource.state !== 'opened' && active.ownsLease) await this.finish(s);
  }
  async handlePipelineEvent(event: EventOf<'pipeline'>, eventId = 'pipeline/' + event.object_attributes.id) {
    const p = event.object_attributes;
    const project = event.merge_request?.target_project_id ?? event.project.id;
    const rows = event.merge_request ? await this.repo.findMergeRequest(project, event.merge_request.iid)
      : await this.repo.findMergeRequestByBranch(project, p.ref);
    if (rows.some(row => row.promotion)) return;
    const updated = new Set<string>();
    for (const row of rows)
      if (await this.repo.updateMergeRequestPipeline(row.id, p.id, p.status)) updated.add(row.id);
    if (p.status !== 'success' && p.status !== 'failed') return;
    const matches = event.merge_request ? [event.merge_request] : await this.gitlab.listOpenMergeRequestsByBranch(project, p.ref);
    if (p.status === 'success') {
      for (const { iid } of matches) {
        const s = await this.repo.getSessionByMr(project, iid);
        if (s?.autoFixAttempts && (s.lastFailedPipelineId ?? 0) <= p.id) await this.repo.updateSessionState(s.id, { autoFixAttempts: 0 });
      }
      return;
    }
    const policy = await loadHubEventPolicy(this.gitlab, this.config.gitlabHubProjectId, this.config.gitlabHubDefaultBranch);
    const options = { bot: this.gitlab.getBotIdentity(), decision: this.options.decision };
    const normalized = normalizeGitLabEvent(eventId, event, this.gitlab);
    const notified = new Set<string>();
    for (const match of matches.length ? matches : [null]) {
      const mr = match && await this.gitlab.getMergeRequest(project, match.iid);
      if (mr && (mr.state !== 'opened' || (mr.sha && p.sha && mr.sha !== p.sha))) continue;
      const context = {
        ...normalized, ref: mr?.source_branch ?? normalized.ref,
        summary: redactGitUrl([normalized.summary, mr?.title].filter(Boolean).join(' · '), this.secrets),
        mr: mr ? { iid: mr.iid, title: mr.title, description: mr.description ?? undefined, assignees: mr.assignees ?? [] } : undefined,
      };
      const { rule, action } = await evaluateEventPolicy(policy, context, options);
      const assigned = mr?.assignees?.some(a => this.gitlab.isBotUser(a.id, a.username));
      const route = rule ? action : assigned ? 'run' : 'ignore';
      const resource = mr?.web_url ?? `${event.project.path_with_namespace ?? project}@${p.ref}`;
      let body = redactGitUrl([`Pipeline #${p.id} failed · ${resource}`, p.url].filter(Boolean).join('\n'), this.secrets);
      if (route === 'notify') {
        await this.gateway.notify(this.gitlab, { eventId, category: 'alert', projectPath: event.project.path_with_namespace, target: rule?.notifyTarget ?? 'resource',
          projectId: project, mrIid: mr?.iid, sha: p.sha, spec: { title: body }, hubIssueLabel: rule?.hubIssueLabel });
        continue;
      }
      if (!mr) {
        if (route === 'run') await this.options.runHubEvent(context, body, rule?.hubIssueLabel, rule);
        continue;
      }
      if (route === 'run') {
        const s = await this.repo.getOrCreateMrSession(project, mr.iid, mr.title);
        const outcome = await this.repo.claimPipelineFailure(s.id, p.id, rule?.maxAutoFixAttempts ?? this.config.mrMaxAutoFixAttempts, body);
        if (outcome === 'skip') continue;
        if (outcome === 'run') { this.wake(s); continue; }
        body += ' · 自动修复次数已用尽，请人工检查。';
        await this.gateway.notify(this.gitlab, { eventId, target: 'resource', projectId: project, mrIid: mr.iid, category: 'alert', spec: { title: body } });
      } else if (rule) continue;
      for (const row of rows) {
        if (row.mrIid !== mr.iid || notified.has(row.sessionId) || (route !== 'run' && !updated.has(row.id))) continue;
        const hub = await this.repo.getSession(row.sessionId);
        if (hub?.sessionKind === 'issue') {
          await this.gateway.notify(this.gitlab, { eventId, category: 'alert', projectPath: event.project.path_with_namespace, target: 'hub_issue',
            projectId: hub.hubProjectId, issueIid: hub.hubIssueIid, spec: { title: body } });
          notified.add(hub.id);
        }
      }
    }
  }
}

function threads(items: SessionInboxRow[]) {
  return [...new Set(items.flatMap(item => item.discussionId ? [item.discussionId] : []))];
}

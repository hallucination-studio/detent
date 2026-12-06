import { hubPermissions } from '../workspace/hub-permissions.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createIssueChannel } from './channel.js';
import { approvedResultPrompt, TurnPrincipal, TurnRuntime, SessionBusy, formatInboxMessages, type Active } from './turn-runtime.js';
import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type {
  ApprovalRequestRow,
  IssueSessionRow,
  ParsedUserIntent,
  PermissionMode,
  SessionStatus,
  SessionInboxRow,
} from '../types.js';
import { createGitLabApiTool, createInspectProjectTool } from '../workspace/gitlab-api-tool.js';
import { redactGitUrl, type GitLabClient } from '../gitlab/client.js';
import { actionableIssueAssign, type WebhookEvent } from '../gitlab/webhook.js';
import { escapeTableCell, formatUserError, renderNote, renderStatus, renderSummary, waitingToolGuidance } from '../gitlab/note-streamer.js';
import { configuredSecrets, logError, scrubJson } from '../gitlab/redact.js';
import { EphemeralSandbox, type TurnSandbox, type WorkspaceGitLab } from '../workspace/ephemeral-sandbox.js';
import { createWorkspaceTools } from '../workspace/mcp-tools.js';
import { ColdHold, PermissionGate, type NativeToolGrant } from '../agent/permission-gate.js';
import { buildSystemPrompt } from '../agent/prompts.js';
import type { AgentRunner } from '../agent/runner.js';
import { loadHubSkills } from '../workflows/hub-agents.js';
import { hasHubUserRole, loadHubUsers } from '../workflows/hub-users.js';
import { normalizeHubValue } from '../workflows/hub-frontmatter.js';
import { mcpToolPolicy } from '../extensions/mcp-config.js';
import { loadHubCapabilities, resolveHubMcpCapabilities } from '../workflows/hub-capabilities.js';
import type { DetentCapabilityPack, DetentExtensions, TurnProfile } from '../extensions.js';
import { createWatchTools, renderPendingWatches, type WatchEngine } from './watch-engine.js';
import { checkIssueClosure, createCloseIssueTool } from './close-issue.js';
import { InteractionGateway } from './interaction-gateway.js';
import { notifyHook } from './lifecycle.js';

export { SessionBusy } from './turn-runtime.js';
const helpHint = '> 💡 发送 `/help` 可随时查看当前工作区的能力与指令。';
type Client = WorkspaceGitLab &
  Pick<
    GitLabClient,
    'createIssueNote' | 'updateIssueNote' | 'syncIssueStatusLabel' | 'getIssue' | 'hasApprovalPermission'
  > & Partial<Pick<GitLabClient, 'listRepositoryTree' | 'getRepositoryFile' | 'closeIssue' | 'getIssueNote' | 'apiScope' | 'api' | 'isBotUser' | 'listProjectApprovers' | 'inspectProject'>>;
type ApprovalTarget = Pick<ApprovalRequestRow, 'approvalType' | 'toolName' | 'toolInput'>;
export class SessionOrchestrator extends TurnRuntime {
  private readonly denialNotices = new Set<string>();
  private readonly debounce = new Map<string, { timer: NodeJS.Timeout; deadline: number }>();
  private readonly waking = new Set<Promise<void>>();
  constructor(
    config: AppConfig,
    repo: DetentRepository,
    readonly gitlab: Client,
    private runner: AgentRunner,
    private extensions: DetentExtensions = {},
    private watchEngine?: WatchEngine,
    gateway = new InteractionGateway(config, repo, extensions.interaction, { gitlab }),
  ) {
    super(config, repo, gateway);
  }
  private async getCapabilities(documentInput?: Awaited<ReturnType<typeof loadHubCapabilities>>): Promise<readonly DetentCapabilityPack[]> {
    const { config, gitlab } = this;
    const { gitlabHubProjectId: hubProjectId, gitlabHubDefaultBranch: hubDefaultBranch } = config;
    const document = documentInput ?? await loadHubCapabilities(gitlab, hubProjectId, hubDefaultBranch);
    const fixed = this.extensions.capabilities ?? [];
    if (document.invalid) return fixed.map(pack => ({ ...pack, enabled: false, tools: [], setupHint: document.error }));
    const dynamic = await this.extensions.resolveCapabilities?.({ config, gitlab, document, hubProjectId, hubDefaultBranch });
    const live = [...(dynamic ?? []), ...resolveHubMcpCapabilities(document, config.secrets)];
    const packs = new Map<string, DetentCapabilityPack>();
    for (const pack of fixed) {
      const name = normalizeHubValue(pack.name);
      const overridden = Object.keys(document.entries).some(key => normalizeHubValue(key) === name);
      packs.set(name, overridden ? { ...pack, enabled: false, tools: [], setupHint: '请检查 Hub capabilities.json 中的能力类型' } : pack);
    }
    for (const pack of live) packs.set(normalizeHubValue(pack.name), pack);
    const resolved = [...packs.values()];
    configuredSecrets(config, resolved.flatMap(pack => pack.mcpServer ? [pack.mcpServer] : []));
    return resolved;
  }
  private resolveTurnProfile(session: IssueSessionRow, capabilities: readonly DetentCapabilityPack[],
    target?: ApprovalTarget) {
    const approval = target && { approvalType: target.approvalType, toolName: target.toolName, toolInput: target.toolInput };
    return this.extensions.resolveTurnProfile?.({
      lookupCoreToolPolicy: async name => {
        const registered = this.extensions.tools?.find(tool => tool.name === name);
        if (registered) return registered.policy;
        const host = new EphemeralSandbox(this.config, this.repo, this.gitlab);
        // Tool definitions capture paths lazily; inspecting their policies does not hydrate a worktree.
        const tools = this.turnTools(session, () => [], host, undefined, undefined, () => {});
        return tools.find(tool => tool.name === name)?.policy;
      },
      session, repo: this.repo, gitlab: this.gitlab, capabilities, purpose: approval ? 'approval' : 'turn', approval,
    });
  }
  private registeredTools(capabilities: readonly DetentCapabilityPack[]) {
    return [...(this.extensions.tools ?? []), ...capabilities.filter(pack => pack.enabled).flatMap(pack => pack.tools)];
  }
  async isExtensionToolEnabled(session: IssueSessionRow, name: string) {
    const capabilities = await this.getCapabilities();
    const profile = await this.resolveTurnProfile(session, capabilities);
    if (profile?.blockedMessage || profile?.readonly) return false;
    const remote = capabilities.find(pack => pack.enabled && pack.mcpServer && mcpToolPolicy(pack.mcpServer, name))?.mcpServer;
    if (remote) return (profile?.enabledMcpServers?.includes(remote.name) ?? !profile?.enabledExtensionTools) &&
      (!profile?.enabledExtensionTools || profile.enabledExtensionTools.includes(name));
    return (profile?.enabledExtensionTools?.includes(name) ?? true) && this.registeredTools(capabilities).some(tool => tool.name === name);
  }
  async resumeSession(id: string, prompt: string, options?: {
    permissionMode?: PermissionMode;
    beforeRun?: (session: IssueSessionRow) => Promise<boolean>;
  }) {
    const session = await this.repo.getSession(id);
    if (!session) throw Error('Unknown session: ' + id);
    await this.withLease(session, async (s, active) => {
      if (options?.beforeRun && !(await options.beforeRun(s))) return;
      if (s.status === 'WAITING_PLAN' || s.status === 'WAITING_TOOL')
        throw Error('Session is waiting for approval');
      await this.setPrincipal(s.id, active, new TurnPrincipal());
      s.permissionMode = options?.permissionMode ?? s.permissionMode;
      await this.run(s, active, prompt);
    });
  }
  async deliverSystemEvent(sessionId: string, eventId: string, content: string, options?: { sender?: string; senderId?: number }): Promise<boolean> {
    const session = await this.repo.getSession(sessionId);
    if (!session || session.status === 'DONE') return false;
    const queued = await this.repo.enqueueSessionInbox({
      sessionId, eventId, sourceKind: 'system', senderId: options?.senderId, senderUsername: options?.sender ?? 'detent',
      content: redactGitUrl(content, this.secrets),
    });
    if (!queued) return false;
    await this.wakeQueuedIssue(session);
    return true;
  }
  async drain() {
    for (const { timer } of this.debounce.values()) clearTimeout(timer);
    this.debounce.clear();
    await Promise.all(this.waking);
  }
  async wakeQueuedIssue(session: IssueSessionRow, debounceSeconds = 0) {
    if (session.status === 'DONE') return;
    const pending = this.debounce.get(session.id);
    clearTimeout(pending?.timer);
    if (debounceSeconds > 0) {
      const now = Date.now();
      const deadline = pending?.deadline ?? now + Math.min(debounceSeconds * 3, 300) * 1000;
      const timer = setTimeout(() => {
        this.debounce.delete(session.id);
        const work = this.wakeQueuedIssue(session).catch(error => { logError('event-wake', error, this.secrets); })
          .finally(() => this.waking.delete(work));
        this.waking.add(work);
      }, Math.min(debounceSeconds * 1000, deadline - now)).unref();
      this.debounce.set(session.id, { timer, deadline });
      return;
    }
    this.debounce.delete(session.id);
    try {
      await this.wakeSession(session, 'inbox');
    } catch (error) {
      if (!(error instanceof SessionBusy)) throw error;
    }
  }
  async wakeSession(candidate: IssueSessionRow, reason: 'expired' | 'inbox') {
    // The Issue runner publishes Issue approvals and may close the Issue.
    if ((reason === 'inbox' && this.debounce.has(candidate.id))) return;
    await this.withLease(candidate, async (s, active) => {
      if (s.handedBack) return;
      const dispatch = await this.repo.getDispatch(s.id);
      if (dispatch) {
        if (dispatch.dispatchState === 'UNCONFIRMED') return;
        if (dispatch.dispatchState === 'IN_FLIGHT') {
          const confirmed = await this.reconcileDispatched(s, dispatch).catch(error => {
            logError('approval-reconciliation', error, this.secrets);
            return false;
          });
          await this.repo.transitionDispatch(dispatch, active.owner, 'IN_FLIGHT', confirmed ? 'COMPLETED' : 'UNCONFIRMED');
          const pending = await this.repo.getLatestPendingApproval(s.id);
          if (!pending) await this.state(s, 'IDLE');
          await this.channel(s).createNote(confirmed ? '已从 GitLab 查证审批操作完成。' : '审批操作的远端结果待核对。自动续跑已停止，请先查证执行记录，再由项目成员用 /reset 开始新的任务。');
          return;
        }
        const intent: ParsedUserIntent = { type: dispatch.status === 'REJECTED' ? 'REJECT' : 'APPROVE', username: dispatch.decidedBy!, userId: dispatch.decidedById!,
          comment: dispatch.decisionComment ?? undefined };
        const profile = await this.resolveTurnProfile(s, await this.getCapabilities(), dispatch);
        if (dispatch.status !== 'REJECTED' && !await this.checkApprovalAuth(s, dispatch, intent, profile, false)) {
          await this.repo.transitionDispatch(dispatch, active.owner, 'QUEUED', 'COMPLETED');
          await this.state(s, 'IDLE');
          await this.channel(s).createNote('审批人的当前权限已变更，操作已取消，请重新申请。');
          return;
        }
        await this.continueDecision(s, dispatch, intent, active, this.resumeAfterDecision.bind(this),
          (session, held, card) => this.executeApprovedTool(session, held, card, intent));
        return;
      }
      if (s.status === 'WAITING_PLAN' || s.status === 'WAITING_TOOL') {
        const pending = await this.repo.getLatestPendingApproval(s.id);
        if (pending && (pending.gitlabNoteId === null || pending.gitlabNoteId === undefined)) {
          await this.expire(s, this.channel(s), '审批卡发布中断');
          await this.state(s, 'IDLE');
          await this.channel(s).createNote('审批卡发布中断，原审批已失效。请回复以重新申请。');
        }
        return;
      }
      if (s.status === 'DONE') return;
      if (reason === 'expired' && !await this.recover(s, this.channel(s))) return;
      const items = await this.drainInbox(s.id, active);
      if (!items.length && reason === 'inbox') return;
      await this.run(s, active, formatInboxMessages(items, this.secrets) || '上轮执行中断，请检查已保存的进度并继续。', undefined,
        items.some(item => item.sourceKind === 'plan') || (reason === 'expired' && s.permissionMode === 'plan'));
    }, undefined, reason === 'expired' ? candidate.lockExpiresAt! : undefined);
  }
  private async reconcileDispatched(s: IssueSessionRow, card: ApprovalRequestRow) {
    const input = card.toolInput;
    if (!['detent_create_release','detent_merge_mr'].includes(card.toolName)) return false;
    if (typeof input.project !== 'string' && typeof input.project !== 'number') return false;
    const project = await this.gitlab.getProject(input.project);
    if (card.toolName === 'detent_create_release' && typeof input.tag_name === 'string' && typeof input.commit_sha === 'string') {
      const tag = await this.gitlab.getTag?.(project.id, input.tag_name);
      if (!tag || tag.commit.id !== input.commit_sha) return false;
      if (input.tag_only) return true;
      const release = await this.gitlab.getRelease?.(project.id, input.tag_name);
      return release?.commit?.id === input.commit_sha && release.name === (input.release_name ?? input.tag_name) &&
        release.description === (input.release_notes ?? '');
    }
    if (card.toolName === 'detent_merge_mr' && typeof input.mr_iid === 'number') {
      const row = (await this.repo.listSessionMergeRequests(s.id)).find(m => m.targetProjectId === project.id && m.mrIid === input.mr_iid);
      if (!row) return false;
      const mr = await this.gitlab.getMergeRequest?.(project.id, row.mrIid);
      const bot = this.gitlab.getBotIdentity?.();
      if (!bot || mr?.state !== 'merged' || mr.merge_user?.id !== bot.id || !mr.merge_commit_sha ||
          mr.target_branch !== input.target_branch || mr.source_branch !== input.source_branch) return false;
      await this.repo.markMergeRequestMerged(row.id, mr.merge_commit_sha, bot.username, row.worktreeId);
      return true;
    }
    return false;
  }
  async handleIssueOpened(event: Extract<WebhookEvent, { object_kind: 'issue' }>) {
    const project = event.project.id;
    if (project !== this.config.gitlabHubProjectId) return;
    const issue = event.object_attributes;
    const reopening = issue.action === 'reopen';
    const previous = reopening ? await this.repo.getSessionByIssue(project, issue.iid) : null;
    if (previous && previous.status !== 'DONE') return;
    if (reopening && !previous && !await this.canReopen(project, issue.iid, event.user.id)) return;
    const s = previous ?? await this.repo.getOrCreateSession(project, issue.iid, issue.title);
    await this.withLease(s, async (session, active) => {
      const opener = TurnPrincipal.human(event.user.id, event.user.username);
      if (reopening && session.status === 'DONE') {
        if (previous && !await this.canReopen(project, issue.iid, event.user.id)) return;
        if (!await this.repo.reopenIssueSession(s.id)) return;
        session.status = 'IDLE';
        session.permissionMode = 'default';
        session.recoveryAttempts = 0;
        await this.setPrincipal(s.id, active, opener);
        const pending = await this.drainInbox(s.id, active, 'note');
        if (pending.length) return this.run(session, active, formatInboxMessages(pending, this.secrets));
        if (session.agentSessionId || session.resetAt) {
          const channel = this.channel(session);
          await channel.syncStatusLabel('IDLE');
          await channel.createNote('> 🔄 工单已重新打开，保留此前上下文。请直接回复需要补充或调整的内容。');
          // A comment can arrive during either GitLab write. Hand off the lease only once the inbox is empty.
          return this.run(session, active, undefined);
        }
      } else {
        if (previous || session.agentSessionId || session.resetAt) return;
        if (!['CODING', 'PLANNING'].includes(session.status)) return;
        await this.setPrincipal(s.id, active, opener);
      }
      const description = issue.description ?? '';
      const directive = !reopening && /^\/plan(?:\s+|$)/.exec(description.trim());
      if (directive && await this.gitlab.hasApprovalPermission(project, event.user.id)) {
        session.status = 'PLANNING';
        session.permissionMode = 'plan';
        await this.repo.updateSessionState(s.id, { status: 'PLANNING', permissionMode: 'plan' }, active.owner);
        const task = description.trim().slice(directive[0].length);
        return this.run(session, active, [issue.title, task].filter(Boolean).join('\n'), undefined, true);
      }
      await this.run(session, active, issue.title + '\n' + description);
    }, previous ? async () => (await this.repo.getSession(s.id))?.status === 'DONE' : undefined);
  }
  private async canReopen(project: number, iid: number, userId: number) {
    return await this.gitlab.hasApprovalPermission(project, userId) && (await this.gitlab.getIssue(project, iid)).state === 'opened';
  }
  async handleIssueAssignees(event: Extract<WebhookEvent, { object_kind: 'issue' }>, eventId?: string) {
    const client = { isBotUser: this.gitlab.isBotUser?.bind(this.gitlab) ?? (() => false) };
    if (actionableIssueAssign(event, client)) return this.handleIssueAssigned(event, eventId);
    const change = event.changes?.assignees;
    const bot = (value: number | { id?: number; username?: string }) => typeof value === 'number'
      ? client.isBotUser(value) : client.isBotUser(value.id, value.username);
    if (!change?.previous.some(bot) || change.current.some(bot)) return;
    const s = await this.repo.getSessionByIssue(event.project.id, event.object_attributes.iid);
    if (!s) return;
    const handedBack = async () => {
      const issue = await this.gitlab.getIssue(s.hubProjectId, s.hubIssueIid);
      return issue.state === 'opened' && Array.isArray(issue.assignees) && !issue.assignees.some(bot);
    };
    if (!await handedBack()) return;
    await this.stop(s);
    await this.withLease(s, async (session, active) => {
      if (!await handedBack()) return;
      await this.repo.expireInbox(s.id, active.owner);
      await this.repo.expireSessionWatches(s.id);
      await this.expire(session, this.channel(s), '已交还人工处理');
      await this.repo.updateSessionState(s.id, { handedBack: true }, active.owner);
      await this.state(session, 'IDLE');
    }, handedBack);
  }
  async handleIssueAssigned(event: Extract<WebhookEvent, { object_kind: 'issue' }>, eventId: string = randomUUID()) {
    const project = event.project.id;
    if (project !== this.config.gitlabHubProjectId || !await this.gitlab.hasApprovalPermission(project, event.user.id)) return;
    const { iid, title, description } = event.object_attributes;
    const session = await this.repo.getOrCreateSession(project, iid, title);
    if (session.handedBack) {
      await this.withLease(session, async (current, active) => {
        const live = await this.gitlab.getIssue(project, iid);
        if (live.assignees?.some(person => this.gitlab.isBotUser?.(person.id, person.username)))
          await this.repo.updateSessionState(current.id, { handedBack: false }, active.owner);
      });
      if ((await this.repo.getSession(session.id))?.handedBack) return;
    }
    const unstarted = ['CODING', 'PLANNING'].includes(session.status) && !session.agentSessionId && !session.lockedByPod;
    if (!unstarted && session.status !== 'IDLE' && session.status !== 'FAILED') return;
    const content = ['工单已指派给你，请检查当前进度并继续处理。', ...(session.resetAt ? [] : [title, description])].filter(Boolean).join('\n');
    await this.deliverSystemEvent(session.id, eventId, content, { sender: event.user.username, senderId: event.user.id });
  }
  private channel(s: IssueSessionRow) {
    return createIssueChannel(this.gitlab, s.hubProjectId, s.hubIssueIid);
  }
  private async state(s: IssueSessionRow, status: SessionStatus, permissionMode?: PermissionMode) {
    await this.repo.updateSessionState(s.id, permissionMode ? { status, permissionMode } : { status }, s.lockedByPod);
    s.status = status;
    await this.channel(s).syncStatusLabel(status);
  }
  private async summary(id: string, includeWorktrees = false) {
    return renderSummary(
      ...(await Promise.all([includeWorktrees ? this.repo.listActiveWorktrees(id) : [], this.repo.listSessionMergeRequests(id)])),
      { includeWorktrees },
    );
  }
  private async run(
    s: IssueSessionRow,
    active: Active,
    prompt: string | undefined,
    nativeGrant?: NativeToolGrant,
    explicitPlan = false,
  ) {
    let next: string | undefined = prompt;
    for (;;) {
      if ((await this.repo.getDispatch(s.id))?.dispatchState === 'UNCONFIRMED') {
        await this.channel(s).createNote('自动续跑已停止。请查证远端执行记录，再用 /reset 开始新的任务。');
        return;
      }
      const pending = next === undefined ? undefined : await this.runTurn(s, active, next, nativeGrant, explicitPlan);
      if (pending instanceof ColdHold) return;
      next = pending && formatInboxMessages(pending, this.secrets);
      nativeGrant = undefined;
      if (next === undefined && !active.controller.signal.aborted && ['IDLE', 'WAITING_PLAN'].includes(s.status)) {
        // A comment can arrive during the final GitLab write or sandbox cleanup.
        if (!active.dispatching && await this.repo.releaseIfInboxEmpty(s.id, active.owner)) {
          active.ownsLease = false;
          return;
        }
        // Only human feedback supersedes a published plan. System callbacks stay
        // in the inbox until the approval resumes the session.
        const late = await this.drainInbox(s.id, active, s.status === 'WAITING_PLAN' ? 'note' : undefined);
        if (late.length) {
          if (s.status === 'WAITING_PLAN') await this.expire(s, this.channel(s), '已按新意见重新规划');
          next = formatInboxMessages(late, this.secrets);
        }
      }
      if (next === undefined) return;
    }
  }
  private async completeTurn(s: IssueSessionRow, result: string) {
    if (s.recoveryAttempts) {
      await this.repo.updateSessionState(s.id, { recoveryAttempts: 0 }, s.lockedByPod);
      s.recoveryAttempts = 0;
    }
    const completed = this.extensions.hooks?.onTurnCompleted;
    if (completed) await notifyHook(async () => completed((await this.repo.getSession(s.id))!, result), this.secrets);
  }
  private turnTools(s: IssueSessionRow, speakerIds: () => readonly number[], host: EphemeralSandbox,
    profile: TurnProfile | undefined, sandbox: TurnSandbox | undefined,
    scheduleClose: (request: { summary: string }) => void, target?: ApprovalTarget) {
    const closeTool = profile && createCloseIssueTool(profile, s.permissionMode, scheduleClose);
    const turnTools = this.watchEngine ? createWatchTools(this.watchEngine) : [];
    if (closeTool) turnTools.push(closeTool);
    if (this.gitlab.inspectProject) turnTools.push(createInspectProjectTool(this.gitlab.inspectProject.bind(this.gitlab), speakerIds));
    if (this.gitlab.api && this.gitlab.apiScope) {
      turnTools.push(createGitLabApiTool({
        api: this.gitlab.api.bind(this.gitlab), apiScope: this.gitlab.apiScope.bind(this.gitlab),
        getProject: this.gitlab.getProject.bind(this.gitlab),
      }, speakerIds, this.config.detentPublicUrl));
    }
    turnTools.push(...createWorkspaceTools(host, sandbox, s.id, s.permissionMode === 'plan' || !!profile?.readonly, {
      canBotMergeMr: profile?.canBotMergeMr && (async params => {
        const current = await this.resolveTurnProfile(s, await this.getCapabilities(), target);
        if (!current?.canBotMergeMr || current.readonly || current.blockedMessage) return { ok: false, reason: '当前流程已撤销 Bot 合并授权' };
        return current.canBotMergeMr(params);
      }),
    }));
    return turnTools;
  }
  private toolOptions(s: IssueSessionRow, active: Active, controller: AbortController, host: EphemeralSandbox,
    capabilities: readonly DetentCapabilityPack[], profile: TurnProfile | undefined, sandbox: TurnSandbox | undefined,
    scheduleClose: (request: { summary: string }) => void, target?: ApprovalTarget) {
    const turnTools = this.turnTools(s, () => active.principal.speakerIds, host, profile, sandbox, scheduleClose, target);
    return {
      session: s, config: this.config, repo: this.repo, controller, channel: this.channel(s), gateway: this.gateway,
      workspaceRoot: sandbox?.workspaceRoot ?? '',
      worktreeRoot: sandbox?.worktreeRoot, scratchDirectory: sandbox?.scratchDirectory,
      capabilities, decisionClient: this.extensions.decisionClient,
      speakerIds: () => active.principal.speakerIds,
      speakerAuthorized: () => this.speakerAuthorized(active, this.gitlab, s.hubProjectId),
      watchEngine: this.watchEngine,
      extensionTools: [...(this.extensions.tools ?? []), ...turnTools],
      profile,
      getProject: this.gitlab.getProject.bind(this.gitlab),
    };
  }
  private async runTurn(s: IssueSessionRow, active: Active, prompt: string, nativeGrant?: NativeToolGrant, explicitPlan = false): Promise<SessionInboxRow[] | ColdHold | undefined> {
    const channel = this.channel(s);
    return this.executeTurn(s, active, {
      gitlab: this.gitlab, runner: this.runner, channel, timeoutMs: this.config.agentTurnTimeoutMs,
      onPlanSubmitted: plan => this.completeTurn(s, plan),
    }, async (start, controller) => {
      const capabilities = await this.getCapabilities();
      const profile = await this.resolveTurnProfile(s, capabilities);
      controller.signal.throwIfAborted();
      if (profile?.blockedMessage?.trim()) {
        await channel.createNote(redactGitUrl(profile.blockedMessage + '\n\n' + helpHint, this.secrets));
        await this.repo.consumeClaimedInbox(s.id, active.owner);
        await this.state(s, 'IDLE');
        return;
      }
      const plan = s.permissionMode === 'plan';
      const { host, sandbox, noteId, streamer, checkpoint, runAgent } = await start({
        heading: plan ? '正在分析需求…' : '正在处理工单…', summary: () => this.summary(s.id),
      });
      const { agentHome, workspaceRoot } = sandbox;
      let closeRequested: { summary: string } | undefined;
      const gate = new PermissionGate({
        ...this.toolOptions(s, active, controller, host, capabilities, profile, sandbox, request => { closeRequested = request; }),
        checkpoint,
        nativeGrant,
        planDirectory: join(agentHome, '.agent', 'plans'),
        openPlan: plan => this.gateway.openPlan(s, plan, channel, noteId, streamer, workspaceRoot, profile),
      });
      const [trees, mrs, watches] = await Promise.all([
        this.repo.listActiveWorktrees(s.id), this.repo.listSessionMergeRequests(s.id), this.repo.listSessionWatches(s.id, true),
      ]);
      const issue = profile?.issueLabels ? undefined : await this.gitlab.getIssue(s.hubProjectId, s.hubIssueIid);
      const author = profile?.issueAuthor ?? issue?.author?.username;
      const systemPrompt = buildSystemPrompt(s, trees, mrs, gate, watches, profile?.assignedToBot, gate.extensionTools.has('mcp__detent__detent_close_issue'), author, active.principal.speaker);
      const { result, publish } = await runAgent({ prompt, gate, issueLabels: profile?.issueLabels ?? issue?.labels,
        systemPrompt: [systemPrompt, profile?.extraSystemPrompt].filter(Boolean).join('\n') });
      const pending = await this.drainInbox(s.id, active);
      if (pending.length) {
        await publish();
      } else if (plan && !profile?.readonly && explicitPlan) {
        await this.gateway.openPlan(s, result, channel, noteId, streamer, workspaceRoot, profile);
        await streamer.finish();
        await this.state(s, 'WAITING_PLAN');
      } else if (closeRequested && profile) {
        await this.finishClose(s, profile, controller.signal, publish);
      } else {
        await publish();
        await this.state(s, 'IDLE');
      }
      await this.completeTurn(s, result);
      if (pending.length) return pending;
    });
  }
  private async finishClose(s: IssueSessionRow, profile: TurnProfile, signal: AbortSignal, publish: () => Promise<unknown>) {
    const checked = await checkIssueClosure(profile, { session: s, repo: this.repo, permissionMode: s.permissionMode });
    if (!checked.ok) throw Error(checked.reason);
    if (!this.gitlab.closeIssue) throw Error('未配置 GitLab 关单接口');
    signal.throwIfAborted();
    await this.archiveWorktrees(s.id, s.lockedByPod);
    signal.throwIfAborted();
    await publish();
    signal.throwIfAborted();
    await this.gitlab.closeIssue(s.hubProjectId, s.hubIssueIid);
    s.status = 'DONE';
    await this.state(s, 'DONE');
  }
  async handleIssueClosed(project: number, iid: number) {
    const s = await this.repo.getSessionByIssue(project, iid);
    if (!s) return;
    const closed = async () => (await this.gitlab.getIssue(project, iid)).state === 'closed';
    if (!await closed()) return;
    await this.stop(s);
    await this.withLease(s, async (session, active) => {
      if (!await closed()) return;
      await this.repo.expireInbox(s.id, active.owner);
      await this.repo.expireSessionWatches(session.id);
      await this.expire(session, this.channel(session), '工单已关闭');
      await this.archiveWorktrees(session.id, session.lockedByPod);
      await this.state(session, 'DONE');
    }, closed);
  }
  async handleUserIntent(project: number, iid: number, intent: ParsedUserIntent, eventId?: string, closedSnapshot = false) {
    if (project !== this.config.gitlabHubProjectId) return;
    const s = await this.repo.getSessionByIssue(project, iid);
    if (intent.type !== 'STATUS' && (closedSnapshot || s?.status === 'DONE') && !await this.canReopen(project, iid, intent.userId)) return;
    if (intent.type === 'HELP') {
      if (!await this.gitlab.hasApprovalPermission(project, intent.userId)) return;
      const ref = this.config.gitlabHubDefaultBranch;
      const [skills, document] = await Promise.all([
        loadHubSkills(this.gitlab, project, ref), loadHubCapabilities(this.gitlab, project, ref),
      ]);
      const capabilities = await this.getCapabilities(document);
      const cell = (text: string, format: 'text' | 'code' = 'text') => escapeTableCell(redactGitUrl(text, this.secrets), format);
      const rows = skills.map(skill => `| ${cell(skill.path, 'code')} | ${cell(skill.description)} |`);
      const packs = capabilities.map(pack => '- ' + cell(pack.name, 'code') + ' · ' +
        (pack.enabled ? '✅ 已就绪' : '⚪ 未开通' + (pack.setupHint ? ' · ' + cell(pack.setupHint) : '')));
      const known = new Set(capabilities.map(pack => normalizeHubValue(pack.name)));
      for (const name of Object.keys(document.entries)) {
        if (!known.has(normalizeHubValue(name))) packs.push('- ' + cell(name, 'code') + ' · ⚪ 未开通');
      }
      await this.gitlab.createIssueNote(project, iid, renderNote([
        '### 可用技能',
        rows.length ? ['| Skill | 说明 |', '| :--- | :--- |', ...rows].join('\n') : '当前工作区尚未登记技能。',
        '### 能力包（capabilities.json）',
        [document.error ?? (!document.present && 'Hub 尚未配置 capabilities.json。'), ...packs].filter(Boolean).join('\n') || '尚未配置能力包。',
        '`/status` 查看进度 · `/plan` 拟定方案 · `/mode ask|auto|turbo` 切换外部操作审批模式',
        '新建工单时可在 GitLab 的模板菜单直接选择对应场景，按提示填写需求。',
        '审批卡上点 👍 批准或 👎 拒绝 · `/abort` 中止 · `/reset` 重置会话',
      ].join('\n\n'), this.secrets));
      return;
    }
    if (!s) return;
    if (intent.type === 'MODE' && intent.approvalMode) {
      const mode = intent.approvalMode;
      const base = Math.max(30, this.config.gitlabMinAccessLevel);
      if (!await this.gitlab.hasApprovalPermission(project, intent.userId, base)) return;
      if (mode === 'turbo' && !await this.gitlab.hasApprovalPermission(project, intent.userId, 40)) {
        const users = await loadHubUsers(this.gitlab, project, this.config.gitlabHubDefaultBranch);
        if (!hasHubUserRole(users.directory, intent.username, 'prod_approver')) {
          await this.channel(s).createNote('切换 turbo 需要 Maintainer 权限或生产审批人角色。');
          return;
        }
      }
      await this.withLease(s, async session => {
        await this.repo.updateSessionState(s.id, { approvalMode: mode }, session.lockedByPod);
        const boundary = {
          ask: '所有受控操作与本地命令均需人工在审批卡确认。',
          auto: '本地沙箱与候选分支操作自动放行，非生产受控写按规则或风控评估，生产变更需人工审批。',
          turbo: '非生产受控写通过硬门禁后自动记账执行，生产环境与人工门禁仍需人工审批。',
        };
        await this.channel(s).createNote('本会话的外部操作审批模式已切换为 `' + mode + '`。' + boundary[mode]);
      });
      return;
    }
    if (intent.type === 'STATUS') {
      if (await this.gitlab.hasApprovalPermission(project, intent.userId)) await this.replyStatus(s);
      return;
    }
    if (
      ['RESET', 'ABORT'].includes(intent.type) &&
      !(await this.gitlab.hasApprovalPermission(project, intent.userId))
    )
      return;
    if (intent.type === 'APPROVE' || intent.type === 'REJECT') return this.voteOnApproval(s, intent);
    if (intent.type !== 'PROMPT') return this.handleSessionCommand(s, intent, eventId);
    if (s.status === 'WAITING_TOOL') {
      const pending = await this.repo.getLatestPendingApproval(s.id);
      if (pending?.approvalType !== 'ASK_USER') {
        if (pending?.approvalType === 'TOOL_USE' && await this.gitlab.hasApprovalPermission(project, intent.userId))
          await this.channel(s).createNote(waitingToolGuidance);
        return;
      }
      if (!intent.userNoteId) return this.voteOnApproval(s, { ...intent, type: 'APPROVE', targetNoteId: pending.gitlabNoteId ?? undefined }, pending);
    }
    const note = { eventId: eventId ?? randomUUID(),
      senderId: intent.userId, senderUsername: intent.username, content: redactGitUrl(intent.comment ?? '', this.secrets) };
    const reopening = s.status === 'DONE';
    if (reopening) {
      if (!await this.repo.reopenIssueSession(s.id, note)) return;
    } else if (intent.userNoteId) {
      const card = await this.repo.routeUserNote({ ...note, sessionId: s.id, sourceKind: 'note' }, intent.userNoteId);
      if (card) {
        // The GitLab note may already be visible while its ID is still being committed.
        if ((card.gitlabNoteId === null || card.gitlabNoteId === undefined)) throw new SessionBusy('等待问题卡发布完成');
        return this.voteOnApproval(s, { ...intent, type: 'APPROVE', targetNoteId: card.gitlabNoteId }, card);
      }
    } else await this.repo.enqueueSessionInbox({ ...note, sessionId: s.id, sourceKind: 'note' });
    // The close or reopen worker may still be releasing its lease when the comment wins the transition.
    const waitForIdle = reopening ? async () => (await this.repo.getSession(s.id))?.status === 'IDLE' : undefined;
    try {
      await this.withLease(s, async (session, active) => {
        if (session.status === 'WAITING_TOOL' || session.status === 'DONE') return;
        const pending = await this.drainInbox(s.id, active);
        if (!pending.length) return;
        await this.expire(session, this.channel(session), '已按新意见重新规划');
        if (session.status === 'WAITING_PLAN') session.permissionMode = 'plan';
        const prompt = formatInboxMessages(pending, this.secrets);
        await this.run(session, active, prompt, undefined, session.status === 'WAITING_PLAN');
      }, waitForIdle);
    } catch (error) {
      if (!(error instanceof SessionBusy)) throw error;
    }
  }
  private async replyStatus(s: IssueSessionRow) {
    const [pending, watches] = await Promise.all([
      this.repo.getLatestPendingApproval(s.id), this.repo.listSessionWatches(s.id, true),
    ]);
    await this.gitlab.createIssueNote(
      s.hubProjectId,
      s.hubIssueIid,
      renderNote([
        renderStatus(s.status, pending, watches.length > 0),
        await renderPendingWatches(watches, this.gitlab, this.config.gitlabBaseUrl, this.secrets),
        await this.summary(s.id, true),
        (await this.extensions.renderStatusExtra?.(s))?.trim(),
      ].filter(Boolean).join('\n\n'), this.secrets),
    );
  }
  private async checkApprovalAuth(s: IssueSessionRow, pending: ApprovalRequestRow, intent: ParsedUserIntent,
    profile: TurnProfile | undefined, notifyDenial: boolean) {
    const { approvalType, toolName, toolInput } = pending;
    if (profile?.blockedMessage?.trim()) return false;
    const { approvalProjectId } = this.channel(s);
    const params = { projectId: approvalProjectId, userId: intent.userId, username: intent.username, approvalType, toolName, toolInput };
    const permitted = profile?.canApprove
      ? await profile.canApprove(params)
      : await this.gitlab.hasApprovalPermission(approvalProjectId, intent.userId);
    if (permitted) return true;
    if (!notifyDenial || intent.type !== 'APPROVE' || !profile?.canApprove ||
        !await this.gitlab.hasApprovalPermission(approvalProjectId, intent.userId)) return false;
    const key = pending.id + ':' + intent.userId;
    if (this.denialNotices.has(key)) return false;
    this.denialNotices.add(key);
    if (this.denialNotices.size > 1024) this.denialNotices.delete(this.denialNotices.values().next().value!);
    try {
      const hint = await profile.formatApprovalDenial?.(params) ?? '> 🔒 @' + escapeTableCell(params.username.replace(/^@+/, '')) + ' 无权审批该操作，请邀请有审批权限的成员在审批卡上点 👍 放行。';
      await this.channel(s).createNote(renderNote(hint, this.secrets));
    } catch (error) {
      this.denialNotices.delete(key);
      throw error;
    }
    return false;
  }

  async voteOnApproval(s: IssueSessionRow, intent: ParsedUserIntent, question?: ApprovalRequestRow, held?: Active) {
    const pending = question ?? (
      intent.targetNoteId !== undefined
        ? await this.repo.getApprovalByNoteId(s.id, intent.targetNoteId)
        : await this.repo.getLatestPendingApproval(s.id));
    if (pending?.status !== 'PENDING') return false;
    if (intent.userNoteId && !pending.gitlabNoteId) throw new SessionBusy('等待审批卡发布完成');
    if (intent.userNoteId && pending.gitlabNoteId && intent.userNoteId < pending.gitlabNoteId) return false;
    const profile = await this.resolveTurnProfile(s, await this.getCapabilities(), pending);
    if (!await this.checkApprovalAuth(s, pending, intent, profile, true)) return false;
    return this.withPendingApproval(s, pending, async (session, lease) => {
      if ((await this.repo.getDispatch(session.id))?.dispatchState === 'UNCONFIRMED') {
        await this.channel(session).createNote('已有审批操作的远端结果待核对。请核实执行记录后用 /reset 开始新的任务。');
        return false;
      }
      const liveCapabilities = await this.getCapabilities();
      const tool = this.registeredTools(liveCapabilities).find(item => item.name === pending.toolName);
      const current = await this.resolveTurnProfile(session, liveCapabilities, pending);
      if (!await this.checkApprovalAuth(session, pending, intent, current, false)) return false;
      return this.applyApproval(session, pending, intent, this.channel(session), lease, async (activeSession, active, prompt, grant) => {
        if (intent.type === 'REJECT' && tool?.rejectionMessage) {
          try { await this.channel(activeSession).createNote(renderNote(tool.rejectionMessage, this.secrets)); }
          catch (error) { logError('approval-rejection-note', error, this.secrets); }
          prompt += '\n告知用户：' + tool.rejectionMessage;
        }
        await this.resumeAfterDecision(activeSession, active, prompt, grant);
      }, (activeSession, active, decision) => this.executeApprovedTool(activeSession, active, decision, intent));
    }, held);
  }
  private resumeAfterDecision(s: IssueSessionRow, active: Active, prompt: string, grant?: NativeToolGrant) {
    // A clarification supplies input to the pending plan. Only approval of the plan starts implementation.
    return this.run(s, active, prompt, grant, s.permissionMode === 'plan');
  }
  private async executeApprovedTool(s: IssueSessionRow, active: Active, decision: ApprovalRequestRow, intent: ParsedUserIntent) {
    const channel = this.channel(s);
    const { toolName } = decision;
    let continuation: string | undefined;
    const secrets = this.secrets;
    const { controller, dispose } = this.turnController(active, this.config.agentTurnTimeoutMs);
    const host = new EphemeralSandbox(this.config, this.repo, this.gitlab, controller.signal,
      project => this.mayReadProject(s, active, this.gitlab, project));
    try {
      const capabilities = await this.getCapabilities();
      const profile = await this.resolveTurnProfile(s, capabilities, decision);
      if (profile?.blockedMessage) {
        await this.repo.transitionDispatch(decision, active.owner, 'QUEUED', 'COMPLETED');
        await channel.createNote(renderNote(profile.blockedMessage, secrets));
        await this.state(s, 'IDLE');
        return;
      }
      if (!await this.checkApprovalAuth(s, decision, intent, profile, false)) throw Error('当前审批权限已变更，请重新申请审批。');
      const registered = this.registeredTools(capabilities).find(tool => tool.name === toolName) ??
        this.turnTools(s, () => active.principal.speakerIds, host, profile, undefined, () => {}, decision).find(tool => tool.name === toolName);
      const needsWorkspace = Boolean(registered?.requiresSandbox);
      // Clients without a file API read the Hub deny rules from its default branch.
      const needsSandbox = needsWorkspace || !this.gitlab.getRepositoryFile;
      const paths = needsSandbox ? await host.turnPaths() : undefined;
      let sandbox: TurnSandbox | undefined;
      let close: { summary: string } | undefined;
      try {
        const gate = new PermissionGate({
          ...this.toolOptions(s, active, controller, host, capabilities, profile, paths, request => { close = request; }, decision),
          checkpoint: async () => { throw Error('已批准的调用不能再次发起审批'); },
        });
        const result = await gate.executeApproved(decision, async () => {
          if (paths) sandbox = await host.prepareTurnSandbox(s, paths, needsWorkspace);
          const settings = await this.gitlab.getRepositoryFile?.(s.hubProjectId, '.claude/settings.json', this.config.gitlabHubDefaultBranch);
          return settings === null || settings === undefined ? sandbox?.hubPermissions?.deny : hubPermissions(settings)?.deny;
        }, this.runner.executeMcpTool?.bind(this.runner), async () => {
          await this.repo.transitionDispatch(decision, active.owner, 'QUEUED', 'IN_FLIGHT');
          decision.dispatchState = 'IN_FLIGHT';
        });
        await this.repo.transitionDispatch(decision, active.owner, 'IN_FLIGHT', 'COMPLETED');
        decision.dispatchState = 'COMPLETED';
        if (registered?.directExecuteOnApproval === 'handoff') {
          const redact = (value: string) => redactGitUrl(value, secrets);
          let progress = `✅ @${intent.username} 已批准，操作已提交。等待异步回调后自动核验。\n\n` +
            (JSON.stringify(scrubJson(result, redact)) ?? 'null').slice(0, 1500);
          try { progress = registered.formatDirectResult?.(result, decision.toolInput, {
            session: s, repo: this.repo, permissionMode: s.permissionMode, workspaceRoot: '', approvalId: decision.id,
            approvedBy: intent.username, profileName: profile?.name, workflow: profile?.workflow,
          }) ?? progress; }
          catch (error) { logError('approved-tool-summary', error, secrets, toolName); }
          await this.repo.updateSessionState(s.id, { status: 'IDLE', recoveryAttempts: 0, continuationSpeakerIds: active.principal.speakerIds }, s.lockedByPod);
          s.status = 'IDLE';
          s.recoveryAttempts = 0;
          try { await channel.syncStatusLabel('IDLE'); }
          catch (error) { logError('approved-tool-label', error, secrets); }
          try { await channel.createNote(renderNote(progress, secrets)); }
          catch (error) { logError('approved-tool-note', error, secrets); }
        } else if (close && profile) {
          const summary = renderNote(close.summary, secrets);
          await this.finishClose(s, profile, controller.signal, () => channel.createNote(summary));
          await this.completeTurn(s, summary);
          return;
        } else continuation = approvedResultPrompt(decision, result, secrets);
      } finally {
        if (sandbox) {
          if (needsWorkspace && active.ownsLease) await host.checkpointAndDestroySandbox(sandbox, s.id);
          else await host.destroy(sandbox);
        }
      }
    } catch (error) {
      if (!active.ownsLease || s.status === 'DONE') throw error;
      if (decision.dispatchState === 'IN_FLIGHT') {
        const confirmed = await this.reconcileDispatched(s, decision).catch(cause => { logError('dispatch-reconciliation', cause, secrets); return false; });
        await this.repo.transitionDispatch(decision, active.owner, 'IN_FLIGHT', confirmed ? 'COMPLETED' : 'UNCONFIRMED');
        if (confirmed) {
          await this.state(s, 'IDLE');
          await channel.createNote('已从 GitLab 查证审批操作完成。');
          return;
        }
        await channel.createNote('远端结果待核对。请先核实审批执行记录，再用 /reset 开始新的任务。');
      }
      else if (decision.dispatchState === 'QUEUED')
        await this.repo.transitionDispatch(decision, active.owner, 'QUEUED', 'COMPLETED');
      logError('approved-tool', error, secrets, toolName);
      await this.state(s, 'FAILED');
      await channel.createNote(formatUserError(error, secrets));
      return;
    } finally {
      dispose();
    }
    await this.run(s, active, continuation);
  }
  private async handleSessionCommand(s: IssueSessionRow, intent: ParsedUserIntent, eventId?: string) {
    const planEvent = intent.type === 'PLAN' && (intent.userNoteId ? 'plan-note:' + intent.userNoteId : eventId);
    if (planEvent && await this.repo.hasInboxEvent(s.id, planEvent)) return;
    const interrupt = intent.type === 'ABORT' || intent.type === 'RESET' ||
      (intent.type === 'PLAN' && await this.gitlab.hasApprovalPermission(s.hubProjectId, intent.userId));
    const stopReason = intent.type === 'PLAN' ? 'plan' : 'abort';
    if (interrupt) await this.stop(s, stopReason);
    await this.withLease(s, async (session, active) => {
      if (planEvent && await this.repo.hasInboxEvent(s.id, planEvent)) return;
      const reset = intent.type === 'RESET';
      const abort = intent.type === 'ABORT';
      const channel = this.channel(session);
      if (reset || abort) await this.repo.expireSessionWatches(session.id);
      await this.expire(session, channel, reset ? '工单已重置' : abort ? '本轮已中止' : '已按新指令继续处理');
      if (reset) {
        await this.repo.resetTranscript(s.id, active.owner);
        session = (await this.repo.getSession(s.id))!;
      }
      if (!reset || intent.comment) await this.setPrincipal(s.id, active, TurnPrincipal.human(intent.userId, intent.username));
      if (abort || (reset && !intent.comment)) {
        if (abort) await this.repo.expireInbox(session.id, active.owner);
        await this.state(session, 'IDLE');
        await channel.createNote(reset ? '工单已重置，请回复新的任务。' : '本轮已中止。');
        return;
      }
      if (intent.type === 'PLAN' || session.status === 'WAITING_PLAN') session.permissionMode = 'plan';
      let prompt = intent.comment || (session.resetAt ? '请根据重置后的指令继续。' : session.issueTitle);
      if (intent.type === 'PLAN' && !intent.comment && !session.resetAt) {
        const issue = await this.gitlab.getIssue(session.hubProjectId, session.hubIssueIid);
        prompt = [issue?.title, issue?.description].filter(Boolean).join('\n') || prompt;
      }
      if (planEvent) {
        if (!await this.repo.stagePlanningInput({ sessionId: s.id, sourceKind: 'plan', eventId: planEvent,
          content: prompt, senderId: intent.userId, senderUsername: intent.username }, active.owner)) return;
        const inputs = await this.drainInbox(s.id, active);
        prompt = formatInboxMessages(inputs, this.secrets);
      }
      await this.run(session, active, prompt, undefined, intent.type === 'PLAN');
    }, interrupt ? async () => {
      const current = await this.repo.getSession(s.id);
      if (current?.lockedByPod && current.lockedByPod !== s.lockedByPod) await this.stop(current, stopReason);
      return !!current;
    } : undefined);
  }
}

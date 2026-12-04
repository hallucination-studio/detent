import { hubPermissions } from '../workspace/hub-permissions.js';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createIssueChannel } from './channel.js';
import { approvedResultPrompt, TurnRuntime, SessionBusy, formatInboxMessages, type Active } from './turn-runtime.js';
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
import type { WebhookEvent } from '../gitlab/webhook.js';
import { escapeTableCell, formatUserError, renderNote, renderStatus, renderSummary, waitingToolGuidance } from '../gitlab/note-streamer.js';
import { configuredSecrets, logError, scrubJson } from '../gitlab/redact.js';
import { EphemeralSandbox, type TurnSandbox, type WorkspaceGitLab } from '../workspace/ephemeral-sandbox.js';
import { createWorkspaceTools, type OnMrCreated } from '../workspace/mcp-tools.js';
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
    private onMrCreated?: OnMrCreated,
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
    if (remote) return profile?.enabledMcpServers?.includes(remote.name) ?? !profile?.enabledExtensionTools;
    return (profile?.enabledExtensionTools?.includes(name) ?? true) && this.registeredTools(capabilities).some(tool => tool.name === name);
  }
  async resumeSession(id: string, prompt: string, options?: {
    permissionMode?: PermissionMode;
    beforeRun?: (session: IssueSessionRow) => Promise<boolean>;
  }) {
    const session = await this.repo.getSession(id);
    if (!session) throw Error('Unknown session: ' + id);
    if (session.sessionKind !== 'issue') throw Error('Expected an Issue session');
    await this.withLease(session, async (s, active) => {
      if (options?.beforeRun && !(await options.beforeRun(s))) return;
      if (s.status === 'WAITING_PLAN' || s.status === 'WAITING_TOOL')
        throw Error('Session is waiting for approval');
      s.permissionMode = options?.permissionMode ?? s.permissionMode;
      await this.run(s, active, prompt);
    });
  }
  async deliverSystemEvent(sessionId: string, eventId: string, content: string, options?: { sender?: string; senderId?: number }): Promise<boolean> {
    const session = await this.repo.getSession(sessionId);
    if (!session || session.sessionKind !== 'issue' || session.status === 'DONE') return false;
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
    if (session.status === 'DONE' || session.sessionKind !== 'issue') return;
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
    if (candidate.promotionBatch || candidate.sessionKind !== 'issue' || (reason === 'inbox' && this.debounce.has(candidate.id))) return;
    await this.withLease(candidate, async (s, active) => {
      if (s.promotionBatch) return;
      if (s.status === 'WAITING_TOOL') {
        if (reason === 'inbox') await this.answerQueuedQuestion(s, active);
        return;
      }
      if (s.status === 'WAITING_PLAN' || s.status === 'DONE') return;
      if (reason === 'expired' && !await this.recover(s, this.channel(s))) return;
      const items = await this.drainInbox(s.id, active);
      if (!items.length && reason === 'inbox') return;
      await this.run(s, active, formatInboxMessages(items, this.secrets) || '上轮执行中断，请检查已保存的进度并继续。');
    }, undefined, reason === 'expired' ? candidate.lockExpiresAt! : undefined);
  }
  async handleIssueOpened(event: Extract<WebhookEvent, { object_kind: 'issue' }>) {
    const project = event.project.id;
    if (project !== this.config.gitlabHubProjectId) return;
    const issue = event.object_attributes;
    const reopening = issue.action === 'reopen';
    const previous = reopening ? await this.repo.getSessionByIssue(project, issue.iid) : null;
    if (previous?.promotionBatch || previous && previous.status !== 'DONE') return;
    if (reopening && !previous && !await this.canReopen(project, issue.iid, event.user.id)) return;
    const s = previous ?? await this.repo.getOrCreateSession(project, issue.iid, issue.title);
    await this.withLease(s, async (session, active) => {
      if (session.promotionBatch) return;
      active.speaker = event.user.username;
      active.speakerIds = [event.user.id];
      if (reopening && session.status === 'DONE') {
        if (previous && !await this.canReopen(project, issue.iid, event.user.id)) return;
        if (!await this.repo.reopenIssueSession(s.id)) return;
        session.status = 'IDLE';
        session.permissionMode = 'default';
        session.recoveryAttempts = 0;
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
      }
      await this.run(session, active, issue.title + '\n' + (issue.description ?? ''));
    }, previous ? async () => (await this.repo.getSession(s.id))?.status === 'DONE' : undefined);
  }
  private async canReopen(project: number, iid: number, userId: number) {
    return await this.gitlab.hasApprovalPermission(project, userId) && (await this.gitlab.getIssue(project, iid)).state === 'opened';
  }
  async handleIssueAssigned(event: Extract<WebhookEvent, { object_kind: 'issue' }>, eventId: string = randomUUID()) {
    const project = event.project.id;
    if (project !== this.config.gitlabHubProjectId || !await this.gitlab.hasApprovalPermission(project, event.user.id)) return;
    const { iid, title, description } = event.object_attributes;
    const session = await this.repo.getOrCreateSession(project, iid, title);
    if (session.promotionBatch) return;
    const unstarted = ['CODING', 'PLANNING'].includes(session.status) && !session.agentSessionId && !session.lockedByPod;
    if (!unstarted && session.status !== 'IDLE' && session.status !== 'FAILED') return;
    const content = ['工单已指派给你，请检查当前进度并继续处理。', ...(session.resetAt ? [] : [title, description])].filter(Boolean).join('\n');
    await this.deliverSystemEvent(session.id, eventId, content, { sender: event.user.username, senderId: event.user.id });
  }
  private channel(s: IssueSessionRow) {
    return createIssueChannel(this.gitlab, s.hubProjectId, s.hubIssueIid);
  }
  private async state(s: IssueSessionRow, status: SessionStatus, permissionMode?: PermissionMode) {
    await this.repo.updateSessionState(s.id, permissionMode ? { status, permissionMode } : { status });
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
      const pending = next === undefined ? undefined : await this.runTurn(s, active, next, nativeGrant, explicitPlan);
      if (pending instanceof ColdHold) {
        const { approval } = pending;
        if (approval.approvalType === 'ASK_USER') return this.answerQueuedQuestion(s, active, approval);
        return;
      }
      next = pending && formatInboxMessages(pending, this.secrets);
      nativeGrant = undefined;
      if (next === undefined && !active.controller.signal.aborted && ['IDLE', 'WAITING_PLAN'].includes(s.status)) {
        // A comment can arrive during the final GitLab write or sandbox cleanup.
        if (await this.repo.releaseIfInboxEmpty(s.id, active.owner)) {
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
      await this.repo.updateSessionState(s.id, { recoveryAttempts: 0 });
      s.recoveryAttempts = 0;
    }
    const completed = this.extensions.hooks?.onTurnCompleted;
    if (completed) await notifyHook(async () => completed((await this.repo.getSession(s.id))!, result), this.secrets);
  }
  private toolOptions(s: IssueSessionRow, active: Active, controller: AbortController, host: EphemeralSandbox,
    capabilities: readonly DetentCapabilityPack[], profile: TurnProfile | undefined, sandbox: TurnSandbox | undefined,
    scheduleClose: (request: { summary: string }) => void, target?: ApprovalTarget) {
    const closeTool = profile && createCloseIssueTool(profile, s.permissionMode, scheduleClose);
    const turnTools = this.watchEngine ? createWatchTools(this.watchEngine) : [];
    if (closeTool) turnTools.push(closeTool);
    if (this.gitlab.inspectProject) turnTools.push(createInspectProjectTool(this.gitlab.inspectProject.bind(this.gitlab), () => active.speakerIds ?? []));
    if (this.gitlab.api && this.gitlab.apiScope) {
      turnTools.push(createGitLabApiTool({
        api: this.gitlab.api.bind(this.gitlab), apiScope: this.gitlab.apiScope.bind(this.gitlab),
        getProject: this.gitlab.getProject.bind(this.gitlab),
      }, () => active.speakerIds ?? [], this.config.detentPublicUrl));
    }
    if (sandbox) turnTools.push(...createWorkspaceTools(host, sandbox, s.id, s.permissionMode === 'plan' || !!profile?.readonly, {
      canBotMergeMr: profile?.canBotMergeMr && (async params => {
        const current = await this.resolveTurnProfile(s, await this.getCapabilities(), target);
        if (!current?.canBotMergeMr || current.readonly || current.blockedMessage) return { ok: false, reason: '当前流程已撤销 Bot 合并授权' };
        return current.canBotMergeMr(params);
      }),
      onMrCreated: async mr => this.onMrCreated?.(mr, active.speakerIds?.length === 1
        ? { id: active.speakerIds[0] ?? undefined, username: active.speaker } : undefined),
    }));
    return {
      session: s, config: this.config, repo: this.repo, controller, channel: this.channel(s), gateway: this.gateway,
      workspaceRoot: sandbox?.workspaceRoot ?? '',
      capabilities, decisionClient: this.extensions.decisionClient,
      speakerAuthorized: () => this.speakerAuthorized(active, this.gitlab, s.hubProjectId),
      watchEngine: this.watchEngine,
      extensionTools: [...(this.extensions.tools ?? []), ...turnTools],
      profile: profile?.enabledExtensionTools
        ? { ...profile, enabledExtensionTools: [...profile.enabledExtensionTools, ...turnTools.map(tool => tool.name)] }
        : profile,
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
      const systemPrompt = buildSystemPrompt(s, trees, mrs, gate.readonly, watches, profile?.assignedToBot, gate.extensionTools.has('mcp__detent__detent_close_issue'), author, active.speaker);
      const { result, publish } = await runAgent({ prompt, gate, issueLabels: profile?.issueLabels ?? issue?.labels,
        systemPrompt: [systemPrompt, profile?.extraSystemPrompt].filter(Boolean).join('\n') });
      const pending = await this.drainInbox(s.id, active);
      if (pending.length) {
        await publish();
      } else if (plan && !profile?.readonly && explicitPlan) {
        await this.gateway.openPlan(s, result, channel, noteId, streamer, workspaceRoot, profile);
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
    await this.archiveWorktrees(s.id);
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
    await this.stop(s);
    await this.withLease(s, async (session) => {
      await this.repo.expireSessionWatches(session.id);
      await this.expire(session, this.channel(session), '工单已关闭');
      await this.archiveWorktrees(session.id);
      await this.state(session, 'DONE');
    });
  }
  async handleUserIntent(project: number, iid: number, intent: ParsedUserIntent, eventId?: string, closedSnapshot = false) {
    if (project !== this.config.gitlabHubProjectId) return;
    const s = await this.repo.getSessionByIssue(project, iid);
    if (s?.promotionBatch && intent.type !== 'STATUS' && intent.type !== 'HELP') return;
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
      await this.withLease(s, async () => {
        await this.repo.updateSessionState(s.id, { approvalMode: mode });
        await this.channel(s).createNote('本会话的外部操作审批模式已切换为 `' + mode + '`。');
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
    if (intent.type !== 'PROMPT') return this.handleSessionCommand(s, intent);
    if (s.status === 'WAITING_TOOL') {
      const pending = await this.repo.getLatestPendingApproval(s.id);
      if (pending?.status === 'PENDING' && pending.approvalType === 'ASK_USER')
        return this.voteOnApproval(s, { ...intent, type: 'APPROVE', targetNoteId: pending.gitlabNoteId ?? undefined }, pending);
      if (pending?.approvalType === 'TOOL_USE' && await this.gitlab.hasApprovalPermission(project, intent.userId))
        await this.channel(s).createNote(waitingToolGuidance);
      return;
    }
    const note = { eventId: eventId ?? randomUUID(),
      senderId: intent.userId, senderUsername: intent.username, content: redactGitUrl(intent.comment ?? '', this.secrets) };
    const reopening = s.status === 'DONE';
    if (reopening) {
      if (!await this.repo.reopenIssueSession(s.id, note)) return;
    } else await this.repo.enqueueSessionInbox({ ...note, sessionId: s.id, sourceKind: 'note' });
    // The close or reopen worker may still be releasing its lease when the comment wins the transition.
    const waitForIdle = reopening ? async () => (await this.repo.getSession(s.id))?.status === 'IDLE' : undefined;
    try {
      await this.withLease(s, async (session, active) => {
        if (session.status === 'WAITING_TOOL') {
          await this.answerQueuedQuestion(session, active);
          return;
        }
        if (session.status === 'DONE') return;
        const pending = await this.drainInbox(s.id, active);
        if (!pending.length) return;
        await this.expire(session, this.channel(session), '已按新意见重新规划');
        if (session.status === 'WAITING_PLAN') session.permissionMode = 'plan';
        const prompt = formatInboxMessages(pending, this.secrets);
        await this.run(session, active, prompt);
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
        renderStatus(s.status, pending),
        await renderPendingWatches(watches, this.gitlab, this.config.gitlabBaseUrl, this.secrets),
        await this.summary(s.id, true),
        (await this.extensions.renderStatusExtra?.(s))?.trim(),
      ].filter(Boolean).join('\n\n'), this.secrets),
    );
  }
  private async answerQueuedQuestion(s: IssueSessionRow, active: Active, published?: ApprovalRequestRow) {
    const card = published ?? await this.repo.getLatestPendingApproval(s.id);
    if (card?.approvalType !== 'ASK_USER') return;
    // Enqueuers either see the released lease or leave a note for this owner.
    while (!await this.repo.releaseIfInboxEmpty(s.id, active.owner, 'note')) {
      active.controller.signal.throwIfAborted();
      const [reply] = await this.repo.drainSessionInbox(s.id, active.owner, 'note', true);
      if (!reply) return;
      if (!reply.senderId || !reply.senderUsername) {
        await this.channel(s).createNote('此前的回复缺少可核验的账号信息，请在确认卡下重新回复。');
      } else {
        await this.voteOnApproval(s, { type: 'APPROVE', userId: reply.senderId,
          username: reply.senderUsername, comment: reply.content }, card, active);
        if ((await this.repo.getApproval(card.id))?.status !== 'PENDING') return;
      }
    }
    active.ownsLease = false;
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
    if (s.promotionBatch) return false;
    const pending = question ?? (
      intent.targetNoteId !== undefined
        ? await this.repo.getApprovalByNoteId(s.id, intent.targetNoteId)
        : await this.repo.getLatestPendingApproval(s.id));
    if (pending?.status !== 'PENDING') return false;
    const profile = await this.resolveTurnProfile(s, await this.getCapabilities(), pending);
    if (!await this.checkApprovalAuth(s, pending, intent, profile, true)) return false;
    return this.withPendingApproval(s, pending, async (session, lease) => {
      if (session.promotionBatch) return false;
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
        await this.run(activeSession, active, prompt, grant);
      }, (activeSession, active, decision) => this.executeApprovedTool(activeSession, active, decision, intent));
    }, held);
  }
  private async executeApprovedTool(s: IssueSessionRow, active: Active, decision: ApprovalRequestRow, intent: ParsedUserIntent) {
    const channel = this.channel(s);
    const { toolName } = decision;
    let continuation: string | undefined;
    const secrets = this.secrets;
    const host = new EphemeralSandbox(this.config, this.repo, this.gitlab);
    const { controller, dispose } = this.turnController(active, this.config.agentTurnTimeoutMs);
    try {
      const capabilities = await this.getCapabilities();
      const profile = await this.resolveTurnProfile(s, capabilities, decision);
      if (profile?.blockedMessage) {
        await channel.createNote(renderNote(profile.blockedMessage, secrets));
        await this.state(s, 'IDLE');
        return;
      }
      if (!await this.checkApprovalAuth(s, decision, intent, profile, false)) throw Error('当前审批权限已变更，请重新申请审批。');
      const registered = this.registeredTools(capabilities).find(tool => tool.name === toolName);
      const remote = capabilities.some(pack => pack.enabled && pack.mcpServer && mcpToolPolicy(pack.mcpServer, toolName));
      const needsWorkspace = !registered?.directExecuteOnApproval && !remote && !['detent_close_issue', 'detent_gitlab_api'].includes(toolName);
      // Clients without a file API still read Hub deny rules from the checked-out default branch.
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
          if (paths) sandbox = await host.prepareTurnSandbox(s, paths);
          const settings = await this.gitlab.getRepositoryFile?.(s.hubProjectId, '.claude/settings.json', this.config.gitlabHubDefaultBranch);
          return settings === null || settings === undefined ? sandbox?.hubPermissions?.deny : hubPermissions(settings)?.deny;
        }, this.runner.executeMcpTool?.bind(this.runner));
        if (registered?.directExecuteOnApproval === 'handoff') {
          const redact = (value: string) => redactGitUrl(value, secrets);
          let progress = `✅ @${intent.username} 已批准，操作已提交。等待异步回调后自动核验。\n\n` +
            (JSON.stringify(scrubJson(result, redact)) ?? 'null').slice(0, 1500);
          try { progress = registered.formatDirectResult?.(result, decision.toolInput, {
            session: s, repo: this.repo, permissionMode: s.permissionMode, workspaceRoot: '', approvalId: decision.id,
            approvedBy: intent.username, profileName: profile?.name, workflow: profile?.workflow,
          }) ?? progress; }
          catch (error) { logError('approved-tool-summary', error, secrets, toolName); }
          await this.repo.updateSessionState(s.id, { status: 'IDLE', recoveryAttempts: 0 });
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
          if (active.ownsLease) await host.checkpointAndDestroySandbox(sandbox, s.id);
          else await host.destroy(sandbox);
        }
      }
    } catch (error) {
      if (!active.ownsLease || s.status === 'DONE') throw error;
      logError('approved-tool', error, secrets, toolName);
      await this.state(s, 'FAILED');
      await channel.createNote(formatUserError(error, secrets));
      return;
    } finally {
      dispose();
    }
    await this.run(s, active, continuation);
  }
  private async handleSessionCommand(s: IssueSessionRow, intent: ParsedUserIntent) {
    if (intent.type === 'ABORT' || intent.type === 'RESET') await this.stop(s);
    await this.withLease(s, async (session, active) => {
      active.speaker = intent.username;
      active.speakerIds = [intent.userId];
      const reset = intent.type === 'RESET';
      const abort = intent.type === 'ABORT';
      const channel = this.channel(session);
      if (reset || abort) await this.repo.expireSessionWatches(session.id);
      await this.expire(session, channel, reset ? '工单已重置' : abort ? '本轮已中止' : '已按新指令继续处理');
      if (reset) {
        await this.repo.resetTranscript(s.id);
        session = (await this.repo.getSession(s.id))!;
      }
      if (abort || (reset && !intent.comment)) {
        await this.state(session, 'IDLE');
        await channel.createNote(reset ? '工单已重置，请回复新的任务。' : '本轮已中止。');
        return;
      }
      if (intent.type === 'PLAN' || session.status === 'WAITING_PLAN') session.permissionMode = 'plan';
      await this.run(session, active, intent.comment || (session.resetAt ? '请根据重置后的指令继续。' : session.issueTitle),
        undefined, intent.type === 'PLAN');
    });
  }
}

import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AppConfig } from '../config.js';
import type { DetentRepository } from '../db/repository.js';
import type { AnyDetentExtensionTool, DetentCapabilityPack, ExtensionToolContext, SessionLifecycleHooks, TurnProfile } from '../extensions.js';
import type { GitLabClient } from '../gitlab/client.js';
import { configuredSecrets, logError, workspacePathFilter } from '../gitlab/redact.js';
import { renderNote, renderToolApprovalCard } from '../gitlab/note-streamer.js';
import type { ApprovalRequestRow, IssueSessionRow } from '../types.js';
import { safeToAutoApprove } from '../decision/side-effect.js';
import type { DecisionClient } from '../decision/jev-client.js';
import { contained } from '../workspace/contained-path.js';
import { allowedInPlan, isWorkspaceTool, type ToolName } from '../workspace/mcp-tools.js';

import type { SessionChannel } from '../orchestrator/channel.js';
import { reportExpiredApprovals, resolveApproval } from '../orchestrator/lifecycle.js';

type Input = Record<string, unknown>;
export type PermissionDecision = { behavior: 'allow'; updatedInput: Input } | { behavior: 'deny'; message: string };
type GateResult = PermissionDecision & { approvalId?: string; autoApproved?: boolean };
const deny = (message: string): PermissionDecision => ({ behavior: 'deny', message });
export class ToolDenied extends Error {}
export class ColdHold extends Error {
  constructor(readonly approval: ApprovalRequestRow) {
    super(approval.approvalType === 'ASK_USER' ? '💬 需要你的确认，请查看下方问题并直接回复。' :
      '📋 已提交操作审批，请在下方的审批卡中点 👍 放行或 👎 拒绝。');
  }
}
async function protectedTarget(value: unknown, root: string, key = ''): Promise<boolean> {
  if (value && typeof value === 'object') {
    const checks = Object.entries(value).map(([k, v]) => protectedTarget(v, root, Array.isArray(value) ? key : k));
    return (await Promise.all(checks)).some(Boolean);
  }
  if (typeof value !== 'string') return false;
  if (/^(?:(?:target_?)?env(?:ironment)?(?:_?name)?|approver_?tier)$/i.test(key)) return /^(prod|production)$/i.test(value.trim());
  if (!/(?:paths?|files?|file_?name)$/i.test(key)) return false;
  return !await contained(root, value, true);
}

const fileTools = new Set(['Read', 'Edit', 'Write', 'Glob', 'Grep']);
const readTools = new Set(['Read', 'Glob', 'Grep']);
type GateChannel = Pick<SessionChannel, 'createNote' | 'syncStatusLabel'> & Partial<Pick<SessionChannel, 'getNote' | 'updateNote'>>;
type GateContext = ({ channel: GateChannel } |
  { gitlab: Pick<GitLabClient, 'createIssueNote' | 'syncIssueStatusLabel'> }) & {
  allowedWorkspaceTools?: readonly ToolName[];
  decisionClient?: DecisionClient;
  speakerAuthorized?: boolean | (() => Promise<boolean>);
  getProject?: GitLabClient['getProject'];
  config: AppConfig;
  repo: DetentRepository;
  session: IssueSessionRow;
  workspaceRoot: string;
  checkpoint: () => Promise<void>;
  controller: AbortController;
  previousDecision?: ApprovalRequestRow;
  extensionTools?: readonly AnyDetentExtensionTool[];
  capabilities?: readonly DetentCapabilityPack[];
  profile?: TurnProfile;
  watchEngine?: ExtensionToolContext['watchEngine'];
  onApprovalResolved?: SessionLifecycleHooks['onApprovalResolved'];
}
export class PermissionGate {
  private autoWrites = 0;
  private failures = new Map<string, number>();
  private tripped = false;
  private queue: Promise<unknown> = Promise.resolve();
  readonly extensionTools = new Map<string, AnyDetentExtensionTool>();
  readonly readonly: boolean;
  readonly disableBash: boolean;
  private readonly secrets: string[];
  private channel: GateChannel;
  private extensionContext: ExtensionToolContext;
  constructor(private ctx: GateContext) {
    const { session, repo, workspaceRoot, profile } = ctx;
    this.secrets = configuredSecrets(ctx.config);
    this.channel = 'channel' in ctx ? ctx.channel : {
      createNote: body => ctx.gitlab.createIssueNote(session.hubProjectId, session.hubIssueIid, body),
      syncStatusLabel: status => ctx.gitlab.syncIssueStatusLabel(session.hubProjectId, session.hubIssueIid, status),
    };
    this.extensionContext = { watchEngine: ctx.watchEngine, signal: ctx.controller.signal, workflow: profile?.workflow, session, repo, workspaceRoot, permissionMode: session.permissionMode };
    this.readonly = profile?.readonly ?? false;
    if (profile?.name !== undefined) this.extensionContext.profileName = profile.name;
    this.disableBash = profile?.disableBash ?? false;
    const packTools = ctx.capabilities?.filter(pack => pack.enabled).flatMap(pack => pack.tools) ?? [];
    for (const tool of [...(ctx.extensionTools ?? []), ...packTools]) {
      if (profile?.enabledExtensionTools && !profile.enabledExtensionTools.includes(tool.name)) continue;
      const id = 'mcp__detent__' + tool.name;
      if (this.extensionTools.has(id) || isWorkspaceTool(tool.name) || ['Bash', 'Task', 'AskUserQuestion'].includes(tool.name))
        throw Error('Duplicate tool name: ' + tool.name);
      this.extensionTools.set(id, tool);
    }
  }
  // MCP supplies schema-validated input. Approved tools recheck their guard immediately before execution.
  async invokeExtension(id: string, input: Input) {
    const tool = this.extensionTools.get(id);
    if (!tool) throw Error('未启用此工具');
    return this.trackExecution(tool.name, async () => {
      const decision = await this.canUseTool(id, input);
      if (decision.behavior === 'deny') throw new ToolDenied(decision.message);
      const ctx = { ...this.extensionContext };
      if (decision.approvalId) ctx.approvalId = decision.approvalId;
      if (decision.approvalId) {
        const checked = await tool.guard?.(decision.updatedInput, ctx);
        if (checked && !checked.ok) throw new ToolDenied(checked.reason);
        if (checked?.policy === 'manual' && decision.autoApproved) throw new ToolDenied('目标已变更，请重新申请人工审批');
      }
      this.ctx.controller.signal.throwIfAborted();
      return tool.execute(decision.updatedInput, ctx);
    });
  }
  async trackExecution<T>(name: string, execute: () => Promise<T>) {
    try {
      const result = await execute();
      this.recordToolResult(name, false);
      return result;
    } catch (error) {
      if (!(error instanceof ColdHold)) this.recordToolResult(name, true);
      throw error;
    }
  }
  recordToolResult(name: string, failed: boolean) {
    if (!failed) {
      this.failures.delete(name);
      return;
    }
    const count = (this.failures.get(name) ?? 0) + 1;
    this.failures.set(name, count);
    if (count >= 3) this.tripped = true;
  }
  canUseTool(name: string, input: Input): Promise<GateResult> {
    const next = this.queue.then(() => this.decide(name, input));
    this.queue = next.catch(() => {});
    return next;
  }
  private result(a: ApprovalRequestRow, input: Input, extension?: AnyDetentExtensionTool): GateResult {
    if (a.status !== 'APPROVED') return deny(a.decisionComment || '操作已拒绝');
    if (extension) return { behavior: 'allow', updatedInput: input, approvalId: a.id };
    if (a.approvalType === 'ASK_USER') {
      const answers = Object.fromEntries(
        (Array.isArray(input.questions) ? input.questions : []).flatMap((q) =>
          typeof q?.question === 'string' ? [[q.question, a.decisionComment ?? '']] : [],
        ),
      );
      return { behavior: 'allow', updatedInput: { ...input, answers } };
    }
    return { behavior: 'allow', updatedInput: input };
  }
  async preflight(name: string, input: Input): Promise<GateResult | 'ask' | 'manual'> {
    const { session: s, workspaceRoot, controller } = this.ctx;
    controller.signal.throwIfAborted();
    const effectiveReadOnly = s.permissionMode === 'plan' || this.readonly;
    const readOnlyReason = s.permissionMode === 'plan' && !this.readonly && s.sessionKind === 'issue'
      ? '尚未获批实施方案，请先调用 detent_submit_plan 提交方案供用户点 👍 批准。'
      : '当前模式仅允许只读操作';
    if (name === 'Bash' && effectiveReadOnly) return deny(readOnlyReason);
    // Prevent credential-bearing tool arguments from reaching an extension or an approval record.
    const argumentsJson = JSON.stringify(input);
    if (this.secrets.some(secret => argumentsJson.includes(JSON.stringify(secret).slice(1, -1))))
      return deny('工具参数中含有服务端凭证，请移除后再试。');
    const allow: PermissionDecision = { behavior: 'allow', updatedInput: input };
    const extension = this.extensionTools.get(name);
    if (extension) {
      const closeApproval = !this.readonly && extension.name === 'detent_close_issue' && extension.policy === 'always_approve' &&
        (this.ctx.profile?.closePolicy === 'approve' || (this.ctx.profile?.closePolicy === 'auto' && this.ctx.profile.allowPlanCloseApproval));
      const governed = extension.policy === 'always_approve' || extension.policy === 'by_input';
      if (effectiveReadOnly && extension.policy !== 'readonly' && extension.policy !== 'by_input' && !closeApproval)
        return deny(readOnlyReason);
      if (governed && this.previousDecision(extension.name, input))
        return effectiveReadOnly && !closeApproval ? deny(readOnlyReason) : 'ask';
      const checked = await extension.guard?.(input, this.extensionContext);
      if (checked && !checked.ok) return deny(checked.reason);
      if (extension.policy === 'readonly' || (extension.policy === 'by_input' && checked?.policy === 'readonly')) return allow;
      if (effectiveReadOnly && !closeApproval) return deny(readOnlyReason);
      if (checked?.policy === 'manual') return 'manual';
      return governed || extension.policy === 'coding_auto' ? 'ask' : deny('未知工具策略');
    }
    if (name.startsWith('mcp__detent__')) {
      name = name.slice('mcp__detent__'.length);
      if (!isWorkspaceTool(name) && name !== 'AskUserQuestion') return deny('未启用此工具');
    }
    if (isWorkspaceTool(name) && this.ctx.allowedWorkspaceTools && !this.ctx.allowedWorkspaceTools.includes(name)) return deny('未启用此工具');
    if (name === 'Bash') return this.disableBash ? deny('当前角色禁用 Bash') : allow;
    if (fileTools.has(name)) {
      const lookup = name === 'Glob' || name === 'Grep';
      if (
        name === 'Glob' &&
        (typeof input.pattern !== 'string' ||
          path.isAbsolute(input.pattern) ||
          input.pattern.split('/').includes('..'))
      )
        return deny('搜索范围超出工作区');
      if (
        lookup &&
        typeof input.glob === 'string' &&
        (path.isAbsolute(input.glob) || input.glob.split('/').includes('..'))
      )
        return deny('无效的搜索范围');
      if (effectiveReadOnly && !readTools.has(name)) return deny(readOnlyReason);
      if (
        !(await contained(
          workspaceRoot,
          lookup ? (input.path ?? '.') : input.file_path,
          !readTools.has(name),
        ))
      )
        return deny('此模式或路径不允许文件操作');
      return allow;
    }
    if (isWorkspaceTool(name)) {
      if (allowedInPlan(name)) return allow;
      if (effectiveReadOnly) return deny(readOnlyReason);
      return name === 'detent_close_worktree' ? allow : 'ask';
    }
    if (effectiveReadOnly && name !== 'AskUserQuestion') return deny(readOnlyReason);
    if (name !== 'AskUserQuestion') return deny('未启用此工具');
    return 'ask';
  }
  private previousDecision(name: string, input: Input) {
    const previous = this.ctx.previousDecision;
    return previous?.toolName === name && isDeepStrictEqual(previous.toolInput, input) ? previous : undefined;
  }
  private productionTier(extension?: AnyDetentExtensionTool) {
    return this.ctx.profile?.workflow?.approverTier === 'prod' || extension?.approverTier === 'prod' ||
      !!extension && this.ctx.capabilities?.some(pack => pack.enabled && pack.approverTier === 'prod' && pack.tools.includes(extension));
  }
  private async canAutoApprove(name: string, input: Input, extension?: AnyDetentExtensionTool) {
    const { session, config, profile, decisionClient, speakerAuthorized } = this.ctx;
    const mode = session.approvalMode ?? config.approvalMode;
    if (mode === 'ask' || session.permissionMode === 'plan' || this.tripped || this.autoWrites >= config.autoWriteLimit ||
        (mode === 'auto' && !decisionClient) || !speakerAuthorized || this.productionTier(extension)) return false;
    try {
      if (await protectedTarget(name === 'detent_gitlab_api' ? input.body : input, this.ctx.workspaceRoot) || await profile?.requiresHumanApproval?.({ approvalType: 'TOOL_USE', toolName: name, toolInput: input })) return false;
      // These tools publish a whole branch or MR. The input does not enumerate all affected paths.
      if (name === 'detent_commit_and_push') {
        const tree = (await this.ctx.repo.listActiveWorktrees(session.id)).find(t => t.directoryName === input.directory_name);
        if (!tree || tree.targetProjectId === config.gitlabHubProjectId) return false;
      } else if (name === 'detent_merge_mr' || name === 'detent_create_mr') {
        const project = typeof input.project === 'string' ? (await this.ctx.getProject?.(input.project))?.id : input.project;
        if (typeof project !== 'number' || project === config.gitlabHubProjectId) return false;
      }
      if (typeof speakerAuthorized === 'function' && !await speakerAuthorized()) return false;
      return mode === 'turbo' || mode === 'auto' && !!decisionClient && await safeToAutoApprove(decisionClient, name, input, extension?.description);
    } catch (error) {
      logError('auto-approval', error, this.secrets);
      return false;
    }
  }
  private async decide(name: string, input: Input): Promise<GateResult> {
    const policy = await this.preflight(name, input);
    if (typeof policy !== 'string') return policy;
    const { session: s, repo, controller } = this.ctx;
    const extension = this.extensionTools.get(name);
    name = name.replace(/^mcp__detent__/, '');
    const previous = this.previousDecision(name, input);
    if (previous) {
      this.ctx.previousDecision = undefined;
      return this.result(previous, input, extension);
    }
    if (policy !== 'manual' && name !== 'AskUserQuestion' && await this.canAutoApprove(name, input, extension)) {
      controller.signal.throwIfAborted();
      this.autoWrites++;
      const approvalId = extension?.policy === 'always_approve' || extension?.policy === 'by_input'
        ? await repo.recordAutoApproval(s.id, name, input, s.approvalMode ?? this.ctx.config.approvalMode) : undefined;
      return { behavior: 'allow', updatedInput: input, approvalId, ...(approvalId && { autoApproved: true }) };
    }
    controller.signal.throwIfAborted();
    await this.ctx.checkpoint();
    const a = await repo.createApprovalRequest(
      s.id,
      name === 'AskUserQuestion' ? 'ASK_USER' : 'TOOL_USE',
      name,
      input,
    );
    await reportExpiredApprovals(repo, s, a.replacedIds, this.channel, this.ctx.onApprovalResolved, this.secrets);
    try {
      const requireProd = this.productionTier(extension);
      const approverHint = a.approvalType === 'TOOL_USE' ? await this.ctx.profile?.resolveApproverHint?.({
        projectId: s.hubProjectId, approvalType: a.approvalType, toolName: name, toolInput: input,
      }) : undefined;
      const card = await extension?.renderApprovalCard?.(a.id, input, { ...this.extensionContext, approverHint })
        ?? renderToolApprovalCard(a, approverHint ?? (requireProd ? '生产审批人' : '项目成员'), extension?.description, '当前工单 #' + s.hubIssueIid);
      const note = await this.channel.createNote(renderNote(workspacePathFilter(this.ctx.workspaceRoot)(card), this.secrets));
      await repo.updateApprovalNoteId(a.id, note.id);
      a.gitlabNoteId = note.id;
    } catch (error) {
      await resolveApproval(repo, s, a.id, 'EXPIRED', 'detent', '审批卡片发布失败', this.ctx.onApprovalResolved, this.secrets);
      throw error;
    }
    await repo.updateSessionState(s.id, { status: 'WAITING_TOOL' });
    s.status = 'WAITING_TOOL';
    await this.channel.syncStatusLabel('WAITING_TOOL');
    const hold = new ColdHold(a);
    controller.abort(hold);
    throw hold;
  }
}

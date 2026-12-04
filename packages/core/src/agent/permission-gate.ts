import { z } from 'zod';
import { matchGlob } from '../workflows/ocr-runner.js';
import path from 'node:path';
import { localDevCommands, requiresShellApproval } from './shell-permissions.js';
import { isDeepStrictEqual } from 'node:util';
import type { AppConfig } from '../config.js';
import type { AgentRunner } from './runner.js';
import type { DetentRepository } from '../db/repository.js';
import type { AnyDetentExtensionTool, DetentCapabilityPack, ExtensionToolContext, TurnProfile } from '../extensions.js';
import type { GitLabClient } from '../gitlab/client.js';
import { configuredSecrets, containsCredential, logError, redactGitUrl } from '../gitlab/redact.js';
import { approvalParameters, describeTool, type PermissionPromptHint } from '../gitlab/note-streamer.js';
import type { ApprovalRequestRow, IssueSessionRow } from '../types.js';
import { safeToAutoApprove } from '../decision/side-effect.js';
import type { DecisionClient } from '../decision/jev-client.js';
import { contained } from '../workspace/contained-path.js';
import { mcpToolPolicy, type McpServerSpec } from '../extensions/mcp-config.js';

import type { SessionChannel } from '../orchestrator/channel.js';
import { InteractionGateway } from '../orchestrator/interaction-gateway.js';

type Input = Record<string, unknown>;
function targetsProduction(value: unknown, key = ''): boolean {
  if (Array.isArray(value)) return value.some(item => targetsProduction(item, key));
  if (value && typeof value === 'object')
    return Object.entries(value).some(([field, item]) => targetsProduction(item, field));
  return typeof value === 'string' && /^(prod|production)$/i.test(value.trim()) &&
    /^(?:(?:target_?)?env(?:ironment)?(?:_?name)?|approver_?tier)$/i.test(key);
}
export type PermissionDecision = { behavior: 'allow'; updatedInput: Input } | { behavior: 'deny'; message: string };
type GateResult = PermissionDecision & { approvalId?: string; autoApproved?: boolean; approvedBy?: string };
const deny = (message: string): PermissionDecision => ({ behavior: 'deny', message });
export class ToolDenied extends Error {}
export class ColdHold extends Error {
  constructor(readonly approval: ApprovalRequestRow, readonly submittedPlan?: string) {
    super(approval.approvalType === 'ASK_USER' ? '💬 需要你的确认，请查看下方问题并直接回复。' :
      '📋 已提交操作审批，请在下方的审批卡中点 👍 放行或 👎 拒绝。');
  }
}
const fileTools = new Set(['Read', 'Edit', 'MultiEdit', 'Write', 'Glob', 'Grep']);
export function isNativeTool(name: string) {
  return fileTools.has(name) || ['Bash', 'Agent', 'TodoWrite', 'Skill'].includes(name);
}
export type NativeToolGrant = { name: string; input: Input; answer?: string };
const readTools = new Set(['Read', 'Glob', 'Grep']);
type GateChannel = Pick<SessionChannel, 'createNote' | 'syncStatusLabel'> & Partial<Pick<SessionChannel, 'getNote' | 'updateNote'>>;
type GateContext = ({ channel: GateChannel } |
  { gitlab: Pick<GitLabClient, 'createIssueNote' | 'syncIssueStatusLabel'> }) & {
  openPlan?: (plan: string) => Promise<ApprovalRequestRow>;
  planDirectory?: string;
  decisionClient?: DecisionClient;
  speakerAuthorized?: boolean | (() => Promise<boolean>);
  config: AppConfig;
  repo: DetentRepository;
  session: IssueSessionRow;
  workspaceRoot: string;
  checkpoint: () => Promise<void>;
  controller: AbortController;
  nativeGrant?: NativeToolGrant;
  interactive?: boolean;
  getProject?: GitLabClient['getProject'];
  extensionTools?: readonly AnyDetentExtensionTool[];
  capabilities?: readonly DetentCapabilityPack[];
  profile?: TurnProfile;
  watchEngine?: ExtensionToolContext['watchEngine'];
  gateway?: InteractionGateway;
}
export class PermissionGate {
  private autoWrites = 0;
  private failures = new Map<string, number>();
  private tripped = false;
  private queue: Promise<unknown> = Promise.resolve();
  readonly extensionTools = new Map<string, AnyDetentExtensionTool>();
  readonly externalMcpServers: McpServerSpec[];
  readonly readonly: boolean;
  readonly disableBash: boolean;
  private readonly secrets: string[];
  private channel: GateChannel;
  private extensionContext: ExtensionToolContext;
  constructor(private ctx: GateContext) {
    const { session, repo, workspaceRoot, profile } = ctx;
    this.channel = 'channel' in ctx ? ctx.channel : {
      createNote: body => ctx.gitlab.createIssueNote(session.hubProjectId, session.hubIssueIid, body),
      syncStatusLabel: status => ctx.gitlab.syncIssueStatusLabel(session.hubProjectId, session.hubIssueIid, status),
    };
    this.extensionContext = { watchEngine: ctx.watchEngine, signal: ctx.controller.signal, workflow: profile?.workflow, session, repo, workspaceRoot, permissionMode: session.permissionMode };
    this.readonly = profile?.readonly ?? false;
    if (profile?.name !== undefined) this.extensionContext.profileName = profile.name;
    this.disableBash = profile?.disableBash ?? false;
    const packs = ctx.capabilities?.filter(pack => pack.enabled) ?? [];
    this.externalMcpServers = packs.flatMap(({ mcpServer }) => mcpServer &&
      (profile?.enabledMcpServers?.includes(mcpServer.name) ?? !profile?.enabledExtensionTools) ? [mcpServer] : []);
    this.secrets = configuredSecrets(ctx.config, this.externalMcpServers);
    const servers = new Set(['detent']);
    for (const server of this.externalMcpServers) {
      if (servers.has(server.name) || server.name.includes('__')) throw Error('Duplicate MCP server name: ' + server.name);
      servers.add(server.name);
    }
    const packTools = packs.flatMap(pack => pack.tools);
    for (const tool of [...(ctx.extensionTools ?? []), ...packTools]) {
      if (profile?.enabledExtensionTools && !profile.enabledExtensionTools.includes(tool.name)) continue;
      const id = 'mcp__detent__' + tool.name;
      if (this.extensionTools.has(id) || this.externalMcpServers.some(server => tool.name.startsWith(server.name + '__')) || (isNativeTool(tool.name) || ['Task', 'ExitPlanMode', 'AskUserQuestion'].includes(tool.name)))
        throw Error('Duplicate tool name: ' + tool.name);
      this.extensionTools.set(id, tool);
    }
  }
  // MCP supplies schema-validated input. Approved tools recheck their guard immediately before execution.
  async invokeExtension(id: string, input: Input, authorized?: GateResult) {
    const tool = this.extensionTools.get(id);
    if (!tool) throw Error('未启用此工具');
    try {
      const decision = authorized ?? await this.canUseTool(id, input);
      if (decision.behavior === 'deny') throw new ToolDenied(decision.message);
      const ctx = { ...this.extensionContext };
      if (decision.approvalId) {
        ctx.approvalId = decision.approvalId;
        if (authorized?.approvedBy) ctx.approvedBy = authorized.approvedBy;
        const access = await this.extensionAccess(tool, decision.updatedInput, ctx);
        if (typeof access !== 'string') throw new ToolDenied(access.message);
        if (access === 'readonly') ctx.readonlyExecution = true;
        if (access === 'manual' && decision.autoApproved) throw new ToolDenied('目标已变更，请重新申请人工审批');
      }
      this.ctx.controller.signal.throwIfAborted();
      const result = await tool.execute(decision.updatedInput, ctx);
      this.recordToolResult(tool.name, false);
      return result;
    } catch (error) {
      if (!(error instanceof ColdHold)) this.recordToolResult(tool.name, true);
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
  async canUseTool(name: string, input: Input): Promise<GateResult> {
    const policy = await this.preflight(name, input);
    if (typeof policy !== 'string') return policy;
    if (policy === 'ask') {
      const allowed = await this.autoApprove(name, input);
      if (allowed) return allowed;
    }
    const tool = this.extensionTools.get(name);
    // Imperative runners enter here without the SDK schema boundary. Lock the same defaults on their cards.
    return this.requestApproval(name, tool ? z.strictObject(tool.schema).parse(input) : input);
  }
  private serialize<T>(action: () => Promise<T>) {
    const next = this.queue.then(action, action);
    this.queue = next;
    return next;
  }
  get approvalMode() {
    return this.ctx.session.approvalMode ?? this.ctx.config.approvalMode;
  }
  private restrictedToReads(name: string) {
    const close = !this.readonly && name === 'detent_close_issue' &&
      (this.ctx.profile?.closePolicy === 'approve' || this.ctx.profile?.allowPlanCloseApproval);
    return (this.readonly || this.ctx.session.permissionMode === 'plan') && !close;
  }
  private async extensionAccess(tool: AnyDetentExtensionTool, input: Input, ctx: ExtensionToolContext) {
    const readOnly = this.restrictedToReads(tool.name);
    const blocked = () => ({ behavior: 'deny', message: this.readOnlyReason() } as const);
    if (readOnly && tool.policy !== 'readonly' && tool.policy !== 'by_input') return blocked();
    const checked = await tool.guard?.(input, ctx);
    if (checked && !checked.ok) return { behavior: 'deny', message: checked.reason } as const;
    if (checked?.policy !== 'manual' && (tool.policy === 'readonly' || checked?.policy === 'readonly')) return 'readonly';
    if (readOnly) return blocked();
    return checked?.policy === 'manual' || this.ctx.session.permissionMode === 'plan' ? 'manual' : 'write';
  }
  private readOnlyReason() {
    return this.ctx.session.permissionMode === 'plan' && !this.readonly && this.ctx.session.sessionKind === 'issue'
      ? '尚未获批实施方案，请先调用 ExitPlanMode 提交方案供用户点 👍 批准。' : '当前模式仅允许只读操作';
  }
  async executeApproved(decision: ApprovalRequestRow, hubRules: readonly string[] | (() => Promise<readonly string[] | undefined>) = [],
    callExternal?: AgentRunner['executeMcpTool']) {
    const { toolName, toolInput } = decision;
    const tool = !decision.remoteToolName && this.extensionTools.get('mcp__detent__' + toolName);
    const server = !tool && this.externalMcpServers.find(item => mcpToolPolicy(item, toolName));
    const id = 'mcp__' + (tool ? 'detent__' : '') + toolName;
    if (decision.sessionId !== this.ctx.session.id || decision.approvalType !== 'TOOL_USE' || decision.status !== 'APPROVED')
      throw new ToolDenied(decision.decisionComment || '操作未获批准');
    if (this.ctx.profile?.blockedMessage || (!tool && !server)) throw new ToolDenied('该操作已不在当前流程的授权范围内。');
    if (containsCredential([toolName, decision.remoteToolName, toolInput], this.secrets)) throw new ToolDenied('审批参数中含有服务端凭证。');
    if (this.restrictedToReads(toolName)) {
      const policy = tool ? tool.policy : server && mcpToolPolicy(server, toolName);
      if (policy !== 'readonly' && policy !== 'by_input') throw new ToolDenied(this.readOnlyReason());
      if (tool && policy === 'by_input' && typeof hubRules === 'function') {
        const access = await this.extensionAccess(tool, toolInput, { ...this.extensionContext, approvalId: decision.id, approvedBy: decision.decidedBy ?? undefined });
        if (typeof access !== 'string') throw new ToolDenied(access.message);
      }
    }
    this.ctx.controller.signal.throwIfAborted();
    const denyRules = typeof hubRules === 'function' ? await hubRules() : hubRules;
    if (denyRules?.some(rule => {
      const target = rule.split('(', 1)[0];
      return target === 'mcp__' + (server ? server.name : 'detent') || matchGlob(target, id);
    })) throw new ToolDenied('Hub 权限已变更，禁止执行此工具。');
    this.ctx.controller.signal.throwIfAborted();
    if (tool) {
      const parsed = z.strictObject(tool.schema).safeParse(toolInput);
      if (!parsed.success || !isDeepStrictEqual(parsed.data, toolInput))
        throw new ToolDenied('原审批参数与当前工具定义不符，请重新申请审批。');
      return this.invokeExtension(id, parsed.data, { behavior: 'allow', updatedInput: parsed.data,
        approvalId: decision.id, approvedBy: decision.decidedBy ?? undefined });
    }
    if (!server || !callExternal) throw new ToolDenied('当前运行器无法执行此 MCP 工具');
    if (!decision.remoteToolName) throw new ToolDenied('原审批未记录 MCP 工具原名，请重新申请审批。');
    return callExternal(server, toolName.slice(server.name.length + 2), toolInput, this.ctx.controller.signal, decision.remoteToolName);
  }
  async preflight(name: string, input: Input): Promise<GateResult | 'ask' | 'manual'> {
    const { session: s, workspaceRoot, controller } = this.ctx;
    controller.signal.throwIfAborted();
    const effectiveReadOnly = s.permissionMode === 'plan' || this.readonly;
    const readOnlyReason = this.readOnlyReason();
    if (name === 'Bash' && effectiveReadOnly) return deny(readOnlyReason);
    // Prevent credential-bearing tool arguments from reaching an extension or an approval record.
    if (containsCredential([name, input], this.secrets))
      return deny('工具参数中含有服务端凭证，请移除后再试。');
    const allow: PermissionDecision = { behavior: 'allow', updatedInput: input };
    const extension = this.extensionTools.get(name);
    if (extension) {
      const access = await this.extensionAccess(extension, input, this.extensionContext);
      if (typeof access !== 'string' || access === 'manual') return access;
      if (access === 'readonly') return extension.askInManualMode && this.approvalMode === 'ask' ? 'manual' : allow;
      if (this.approvalMode === 'ask') return 'manual';
      if (extension.policy === 'workspace') return await this.reserveWorkspaceWrite(extension, input) ? allow : 'manual';
      return 'ask';
    }
    if (name.startsWith('mcp__')) {
      const externalName = name.slice('mcp__'.length);
      const server = this.externalMcpServers.find(server => externalName.startsWith(server.name + '__'));
      const policy = server && mcpToolPolicy(server, externalName);
      if (!policy) return deny('未启用此工具');
      if (policy !== 'readonly' && effectiveReadOnly) return deny(readOnlyReason);
      return policy === 'readonly' ? allow : 'ask';
    }
    if (name === 'ExitPlanMode') {
      if (s.permissionMode !== 'plan' || this.readonly || !this.ctx.openPlan) return deny('当前不允许提交方案');
      return typeof input.plan === 'string' && input.plan.trim() && input.plan.length <= 16000
        ? 'manual' : deny('请先写好精炼方案（最多 16000 字符）再提交。');
    }
    if (name === 'Bash') {
      if (this.disableBash || input.dangerouslyDisableSandbox) return deny('当前角色或沙箱策略禁止此 Bash 调用');
      if (typeof input.command !== 'string') return deny('缺少 Bash 命令');
      const grantedCommand = this.ctx.nativeGrant?.name === 'Bash' && this.ctx.nativeGrant.input.command === input.command;
      if (grantedCommand || this.approvalMode === 'ask' || requiresShellApproval(input.command)) return 'manual';
      return localDevCommands.includes(input.command.trim()) ? allow : 'ask';
    }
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
      // Native plan mode drafts its Markdown file in the turn's private SDK home.
      if (s.permissionMode === 'plan' && !this.readonly && this.ctx.planDirectory &&
          ['Read', 'Write', 'Edit'].includes(name) && typeof input.file_path === 'string' &&
          path.dirname(input.file_path) === this.ctx.planDirectory && input.file_path.endsWith('.md') &&
          await contained(this.ctx.planDirectory, input.file_path, true)) return allow;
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
    if (effectiveReadOnly && name !== 'AskUserQuestion') return deny(readOnlyReason);
    if (name === 'AskUserQuestion') return 'manual';
    if (['TodoWrite', 'Agent', 'Skill'].includes(name)) {
      if (name === 'Agent' && (input.isolation || input.mode)) return deny('子代理须沿用本轮沙箱和权限');
      return this.approvalMode === 'ask' ? 'manual' : allow;
    }
    return deny('未启用此工具');
  }
  // File cards survive the next pod's workspace path. Only normalize the checked path argument.
  private approvalInput(name: string, input: Input) {
    if (!fileTools.has(name)) return input;
    const key = name === 'Glob' || name === 'Grep' ? 'path' : 'file_path';
    const file = input[key];
    if (typeof file !== 'string' || !path.isAbsolute(file)) return input;
    const relative = path.relative(this.ctx.workspaceRoot, file);
    return relative === '..' || relative.startsWith('..' + path.sep) ? input : { ...input, [key]: relative || '.' };
  }
  private productionTier(extension?: AnyDetentExtensionTool, server?: McpServerSpec) {
    return extension?.approverTier === 'prod' || server?.approverTier === 'prod' ||
      !!extension && this.ctx.capabilities?.some(pack => pack.enabled && pack.approverTier === 'prod' && pack.tools.includes(extension));
  }
  private async mayWrite(name: string, input: Input, extension?: AnyDetentExtensionTool, server?: McpServerSpec) {
    const { profile, speakerAuthorized } = this.ctx;
    if (this.tripped || this.autoWrites >= this.ctx.config.autoWriteLimit || this.productionTier(extension, server) || targetsProduction(input)) return false;
    if (await profile?.requiresHumanApproval?.({ approvalType: 'TOOL_USE', toolName: name, toolInput: input })) return false;
    return typeof speakerAuthorized === 'function' ? speakerAuthorized() : !!speakerAuthorized;
  }
  private reserveWorkspaceWrite(extension: AnyDetentExtensionTool, input: Input) {
    return this.serialize(async () => {
      try {
        if (!await this.mayWrite(extension.name, input, extension)) return false;
      } catch (error) {
        logError('workspace-auto-approval', error, this.secrets);
        return false;
      }
      this.autoWrites++;
      return true;
    });
  }
  // Only called for a request that passed preflight and is eligible for automatic approval.
  autoApprove(id: string, input: Input): Promise<GateResult | undefined> {
    return this.serialize(async () => {
      const { session, decisionClient, controller, repo } = this.ctx;
      const mode = this.approvalMode;
      if (mode === 'ask' || session.permissionMode === 'plan' || (mode === 'auto' && !decisionClient)) return;
      const extension = this.extensionTools.get(id);
      const name = extension?.name ?? id.replace(/^mcp__/, '');
      const server = this.externalMcpServers.find(server => name.startsWith(server.name + '__'));
      try {
        if (!await this.mayWrite(name, input, extension, server)) return;
        if (mode === 'auto' && !await safeToAutoApprove(decisionClient!, name, input, this.ctx.config, extension?.description)) return;
      } catch (error) {
        logError('auto-approval', error, this.secrets);
        return;
      }
      controller.signal.throwIfAborted();
      this.autoWrites++;
      if (id === 'Bash') return { behavior: 'allow', updatedInput: input };
      const approvalId = await repo.recordAutoApproval(session.id, name, input, mode);
      return { behavior: 'allow', updatedInput: input, approvalId, autoApproved: true };
    });
  }
  consumeNativeGrant(name: string, input: Input) {
    const grant = this.ctx.nativeGrant;
    if (!isNativeTool(name) || grant?.name !== name) return false;
    const comparable = (args: Input) => name === 'Bash' ? { ...args, description: undefined } : args;
    if (!isDeepStrictEqual(comparable(this.approvalInput(name, input)), comparable(grant.input))) return false;
    this.ctx.nativeGrant = undefined;
    return true;
  }
  requestApproval(name: string, input: Input, promptHint?: PermissionPromptHint, remoteToolName?: string) {
    if (this.ctx.interactive === false) return Promise.resolve(deny('此后台步骤不申请工具审批，请依据已有证据完成工作。'));
    return this.serialize(() => this.humanDecision(name, input, promptHint, remoteToolName));
  }
  private async humanDecision(name: string, input: Input, promptHint?: PermissionPromptHint, remoteToolName?: string): Promise<GateResult> {
    const { session: s, repo, controller } = this.ctx;
    controller.signal.throwIfAborted();
    const extension = this.extensionTools.get(name);
    if (name === 'ExitPlanMode') {
      await this.ctx.checkpoint();
      controller.signal.throwIfAborted();
      const plan = String(input.plan).trim();
      const approval = await this.ctx.openPlan!(plan);
      await repo.updateSessionState(s.id, { status: 'WAITING_PLAN' });
      s.status = 'WAITING_PLAN';
      await this.channel.syncStatusLabel('WAITING_PLAN');
      const hold = new ColdHold(approval, plan);
      controller.abort(hold);
      throw hold;
    }
    name = name.replace(extension ? /^mcp__detent__/ : /^mcp__/, '');
    const server = !extension ? this.externalMcpServers.find(server => name.startsWith(server.name + '__')) : undefined;
    if (server && remoteToolName === undefined) {
      const identifier = name.slice(server.name.length + 2);
      remoteToolName = server.rawToolNames && Object.hasOwn(server.rawToolNames, identifier) ? server.rawToolNames[identifier] : identifier;
    }
    if (remoteToolName && containsCredential(remoteToolName, this.secrets)) return deny('工具名中含有服务端凭证');
    const grant = this.ctx.nativeGrant;
    if (name === 'AskUserQuestion' && grant?.name === name && grant.answer !== undefined &&
        Array.isArray(input.questions) && isDeepStrictEqual(input.questions, grant.input.questions)) {
      this.ctx.nativeGrant = undefined;
      const answers = Object.fromEntries(input.questions.flatMap(q =>
        typeof q?.question === 'string' ? [[q.question, grant.answer]] : []));
      return { behavior: 'allow', updatedInput: { ...input, answers } };
    }
    if (this.consumeNativeGrant(name, input)) return { behavior: 'allow', updatedInput: input };
    await this.ctx.checkpoint();
    const type = name === 'AskUserQuestion' ? 'ASK_USER' : 'TOOL_USE';
    const isProd = !!this.productionTier(extension, server) || targetsProduction(input);
    const gateway = this.ctx.gateway ?? new InteractionGateway(this.ctx.config, repo);
    const a = await gateway.openInteraction(s, type, name, this.approvalInput(name, input), this.channel, async targetHint => {
      const approverHint = targetHint ?? (isProd ? '生产审批人' : '项目成员');
      const custom = await extension?.describeApproval?.(input, { ...this.extensionContext, approverHint: targetHint });
      if (custom) {
        if (custom.details?.summary === '调用参数') return custom;
        const details = approvalParameters(input);
        if (custom.details) details.content = custom.details.summary + '\n\n' + custom.details.content + '\n\n' + details.content;
        return { ...custom, approverHint: custom.approverHint ?? approverHint, details };
      }
      const ref = input.project ?? input.target_project_id ?? input.project_id;
      const target = ref ?? input.target ?? input.file_path ?? input.path;
      let scope = typeof target === 'string' || typeof target === 'number' ? String(target) : '当前工单 #' + s.hubIssueIid;
      if (typeof ref === 'number' || typeof ref === 'string' && /^\d+$/.test(ref)) {
        const project = await this.ctx.getProject?.(ref);
        if (!project?.path_with_namespace) throw Error('无法解析目标仓库，请核对项目路径');
        scope = project.path_with_namespace;
      } else if (/^\d+$/.test(scope)) scope = '目标 #' + scope;
      if (typeof input.environment === 'string') scope += '（环境 ' + input.environment + '）';
      const capability = server && (this.ctx.capabilities?.find(pack => pack.mcpServer === server)?.name ?? server.name);
      return describeTool({ approvalType: type, toolInput: input, toolName: name }, { approverHint, scope, capability,
        description: extension?.description ?? (server ? '调用 ' + name.slice(server.name.length + 2) : undefined),
        promptHint: promptHint && Object.fromEntries(Object.entries(promptHint).filter(([, value]) => value)
          .map(([key, value]) => [key, redactGitUrl(value!, this.secrets)])),
      });
    }, { workspaceRoot: this.ctx.workspaceRoot, isProd, remoteToolName, profile: this.ctx.profile });
    await repo.updateSessionState(s.id, { status: 'WAITING_TOOL' });
    s.status = 'WAITING_TOOL';
    await this.channel.syncStatusLabel('WAITING_TOOL');
    const hold = new ColdHold(a);
    controller.abort(hold);
    throw hold;
  }
}

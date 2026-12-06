import { isDeepStrictEqual } from 'node:util';
import { join, relative, sep } from 'node:path';
import type { CanUseTool, HookCallback, Query } from '@anthropic-ai/claude-agent-sdk';
import { containsCredential, logError, redactGitUrl, resolveMcpTool, type TurnInput } from '@detent/core';
import { z } from 'zod';
import { withDiscoveredMcpTool } from './approved-mcp.js';

type Args = Record<string, unknown>;
type Gate = TurnInput['gate'];
type Verdict = Awaited<ReturnType<Gate['canUseTool']>>;
type Check = Awaited<ReturnType<Gate['preflight']>>;
type Call = {
  name: string;
  raw: Args;
  remoteToolName?: string;
  input: Args;
  check: Check;
  grant?: Verdict;
  automatic?: Promise<Verdict | undefined>;
};

const files = ['Read', 'Glob', 'Grep', 'Edit', 'MultiEdit', 'Write'];
const coding = ['TodoWrite', 'Agent', 'Skill'];
const deny = (message: string) => ({ behavior: 'deny', message } as const);

export class TurnPermissions {
  readonly builtins: string[];
  readonly allow: string[];
  private calls = new Map<string, Call | null>();
  constructor(private turn: TurnInput, private secrets: string[], private serverStatus: Query['mcpServerStatus']) {
    const { gate } = turn;
    this.builtins = [...files, ...coding, 'Bash', 'AskUserQuestion', 'ExitPlanMode'].filter(name => !gate.enabledNativeTools || gate.enabledNativeTools.includes(name));
    if (turn.sandbox.hubPermissions && containsCredential(turn.sandbox.hubPermissions, secrets)) throw Error('Hub 权限配置中含有服务端凭证');
    const daily = gate.approvalMode !== 'ask';
    const writable = !gate.readonly && turn.session.permissionMode !== 'plan';
    this.allow = gate.readonly ? ['Read', 'Glob', 'Grep'] : [...files];
    // Bash always passes through SDK path and Hub rule evaluation after the root preflight.
    if (daily && writable) this.allow.push(...coding);
    this.allow = this.allow.filter(name => this.builtins.includes(name.split('(', 1)[0]));
    for (const [name, tool] of gate.extensionTools) {
      if ((tool.policy === 'readonly' && (!tool.askInManualMode || daily)) || (daily && writable && tool.policy === 'workspace')) this.allow.push(name);
    }
  }
  // Hub file rules are relative to the SDK cwd, including when a caller used the physical worktree path.
  private workspaceFileInput(name: string, input: Args) {
    const { worktreeRoot, workspaceRoot } = this.turn.sandbox;
    if (!worktreeRoot || !files.includes(name)) return;
    const key = name === 'Glob' || name === 'Grep' ? 'path' : 'file_path';
    const file = input[key];
    if (typeof file !== 'string' || (file !== worktreeRoot && !file.startsWith(worktreeRoot + sep))) return;
    const logical = join(workspaceRoot, 'projects', relative(worktreeRoot, file));
    if (logical !== file) return { ...input, [key]: logical };
  }
  before: HookCallback = async event => {
    if (event.hook_event_name !== 'PreToolUse') return {};
    const { tool_name: name, tool_use_id: id, tool_input: raw } = event;
    let check: Check;
    let input: Args;
    let updatedInput: Args | undefined;
    try {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw) || this.calls.has(id)) throw Error('Invalid SDK tool call');
      this.calls.set(id, null);
      const tool = this.turn.gate.extensionTools.get(name);
      const server = this.turn.externalMcpServers.find(s => name.startsWith('mcp__' + s.name + '__'));
      let remoteToolName: string | undefined;
      if (server) {
        const identifier = name.slice(('mcp__' + server.name + '__').length);
        const live = (await this.serverStatus()).find(s => s.name === server.name && s.status === 'connected');
        const selected = resolveMcpTool(server, identifier, live?.tools ?? []);
        // SDK status can deduplicate normalized names. Check the full remote inventory as well.
        remoteToolName = await withDiscoveredMcpTool(server, identifier, this.turn.controller.signal, tool => tool.name);
        if (remoteToolName !== selected.name) throw Error('SDK 与 MCP 服务的工具名称不一致');
      }
      // MCP applies schema defaults and transforms. Bind the same parsed arguments to the execution grant.
      input = tool ? z.strictObject(tool.schema).parse(raw) : raw as Args;
      check = await this.turn.gate.preflight(name, input);
      updatedInput = this.workspaceFileInput(name, input);
      if (updatedInput) {
        input = updatedInput;
        if (typeof check !== 'string' && check.behavior === 'allow') check = { behavior: 'allow', updatedInput };
      }
      if (typeof check !== 'string' && check.behavior === 'deny') check = deny(redactGitUrl(check.message, this.secrets));
      this.calls.set(id, { name, raw: raw as Args, remoteToolName, input, check, grant: typeof check === 'object' ? check : undefined });
    } catch (error) {
      check = deny(logError('tool-preflight', error, this.secrets));
    }
    if (typeof check === 'string') return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', updatedInput } };
    if (check.behavior === 'deny') return { hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: check.message,
    } };
    if (updatedInput) return { hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput } };
    // A conditional read (e.g. GitLab GET) has no unconditional SDK allow rule.
    const rules = this.turn.sandbox.hubPermissions;
    if (!this.allow.includes(name) && name !== 'Bash' && !rules?.ask?.length && !rules?.deny?.length)
      return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } };
    return {};
  };
  private match(id: string | undefined, name: string, raw: unknown) {
    const call = id && this.calls.get(id);
    return call && call.name === name && (isDeepStrictEqual(call.raw, raw) ||
      files.includes(name) && isDeepStrictEqual(call.input, raw)) ? call : undefined;
  }
  private automatic(call: Call) {
    if (call.check !== 'ask') return;
    return call.automatic ??= this.turn.gate.autoApprove(call.name, call.input).then(result => call.grant = result);
  }
  permissionRequest: HookCallback = async (event, id) => {
    if (event.hook_event_name !== 'PermissionRequest') return {};
    const call = this.match(id, event.tool_name, event.tool_input);
    // Only canUseTool receives the SDK's matched-ask-rule metadata. In a turn with
    // Hub ask rules defer to that callback so a racing hook cannot override a rule.
    if (!call || this.turn.sandbox.hubPermissions?.ask?.length) return {};
    const result = await this.automatic(call);
    return result?.behavior === 'allow' ? { hookSpecificOutput: {
      hookEventName: 'PermissionRequest', decision: { behavior: 'allow' },
    } } : {};
  };
  canUseTool: CanUseTool = async (name, raw, options) => {
    const call = this.match(options.toolUseID, name, raw);
    if (!call) return deny('缺少与调用匹配的权限检查');
    const file = name === 'Glob' || name === 'Grep' ? call.input.path : call.input.file_path;
    // The SDK reports the physical path when a checked workspace/projects path traverses the turn's mount point.
    if (options.blockedPath && (typeof call.check !== 'string' && call.check.behavior === 'deny' || !files.includes(name) ||
      typeof file !== 'string' || (options.blockedPath !== file && options.blockedPath !== this.turn.gate.physicalFilePath(file)))) {
      this.turn.gate.consumeNativeGrant(name, call.input);
      return deny('SDK 已拦截受限路径：沙箱强制写保护。请改用受支持的扩展工具或只读方式，禁止改写命令重试。');
    }
    if (typeof call.check !== 'string' && call.check.behavior === 'deny') return call.check;
    // A PreToolUse ask is eligible only when the SDK found no overriding rule.
    // Older CLIs without the reason type must prompt when Hub rules are present.
    const reason = 'decisionReasonType' in options ? options.decisionReasonType : undefined;
    const conditionalRead = typeof call.check !== 'string' && name.startsWith('mcp__') && !this.allow.includes(name);
    const askRules = this.turn.sandbox.hubPermissions?.ask ?? [];
    const hubAsk = name === 'Bash'
      ? (!reason || reason === 'rule') && askRules.some(rule => ['Bash', '*'].includes(rule.split('(', 1)[0]))
      : askRules.length && (!reason || reason === 'rule' || (!conditionalRead && reason !== 'hook'));
    if (!options.matchedAskRule && !hubAsk) {
      if (typeof call.check !== 'string') return call.check;
      const result = await this.automatic(call);
      if (result) return result;
    }
    const { title, displayName, description, decisionReason } = options;
    // AskUserQuestion rejects extra top-level fields in the CLI. Carry Detent recipients through its source metadata.
    const source = name === 'AskUserQuestion' && (call.input.metadata as { source?: unknown } | undefined)?.source;
    const recipients = typeof source === 'string' && source.startsWith('recipient:') ? source.slice('recipient:'.length).split(',') : undefined;
    call.grant = await this.turn.gate.requestApproval(name, recipients ? { ...call.input, recipient: recipients } : call.input,
      { title, displayName, description, decisionReason }, call.remoteToolName);
    if (recipients && call.grant.behavior === 'allow') return { ...call.grant, updatedInput: { ...raw, answers: call.grant.updatedInput.answers } };
    return call.grant;
  };
  takeGrant(id: string | undefined, name: string, input: Args) {
    if (!id) return deny('工具执行缺少调用 ID');
    const call = this.calls.get(id);
    if (!call || call.name !== name || !isDeepStrictEqual(call.input, input)) return deny('工具执行与已检查的调用不匹配');
    this.calls.delete(id);
    return call.grant ?? deny('工具执行缺少授权');
  }
  async finish(id: string, success: boolean) {
    const grant = this.calls.get(id)?.grant;
    if (grant?.autoApproved && grant.approvalId) {
      try { await this.turn.gate.finishAutomatic(grant.approvalId, success); }
      catch (error) {
        logError('approval-ledger-after-execution', error, this.secrets);
        this.turn.controller.abort(Error('外部操作审批回写待核对，请核实验收记录。'));
        throw error;
      }
    }
    this.calls.delete(id);
  }
}

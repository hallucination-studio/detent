import { constants } from 'node:fs';
import { access, lstat, open, mkdir, mkdtemp, readdir, readFile, writeFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createSdkMcpServer, query, tool } from '@anthropic-ai/claude-agent-sdk';
import {
  ColdHold, StopTurn, ToolDenied, ToolTrace, configuredSecrets, formatInboxMessages, hubMarkdownMetadata, hubFrontmatter, logError,
  redactGitUrl, scrubJson,
  type AgentRunner, type AppConfig, type TurnInput,
} from '@detent/core';
import { z } from 'zod';
import { executeMcpTool } from './approved-mcp.js';
import { TaskProgress } from './task-progress.js';
import { TurnPermissions } from './permissions.js';
import { openModelTransport } from './model-transport.js';

const launchMarker = /Spawning Claude Code(?: \(custom\)| process| native binary)?:/;
const lineBoundary = /(?<=\n)|(?<=\r)(?!\n)/;

const textDelta = z.object({
  type: z.literal('content_block_delta'),
  delta: z.object({ type: z.literal('text_delta'), text: z.string() }),
});

const todoInput = z.object({ todos: z.array(z.object({
  content: z.string(), status: z.enum(['pending', 'in_progress', 'completed']),
})) });

// Prepared workspaces expose CLAUDE.md for native discovery in both the main thread and subagents.
// Older callers may supply only a standalone Hub instruction file.
async function extraHubInstructions(root: string) {
  try {
    await access(join(root, 'CLAUDE.md'));
    return '';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const name of ['AGENTS.md', 'AGENT.md']) {
    try { return await readFile(join(root, name), 'utf8'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  return '';
}

async function openingSkills(root: string) {
  const dir = join(root, 'skills');
  const info = await lstat(dir).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!info?.isDirectory()) return '';
  const entries = (await readdir(dir, { withFileTypes: true })).filter(entry => entry.isDirectory())
    .map(entry => entry.name).filter(name => /^[a-zA-Z0-9_.-]+$/.test(name)).sort().slice(0, 32);
  const items: string[] = [];
  for (const name of entries) {
    const path = 'skills/' + name + '/SKILL.md';
    const handle = await open(join(root, path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (error.code !== 'ENOENT' && error.code !== 'ELOOP') throw error;
    });
    if (!handle) continue;
    try {
      if (!(await handle.stat()).isFile()) continue;
      const bytes = Buffer.alloc(8192);
      const { bytesRead } = await handle.read(bytes);
      const metadata = hubMarkdownMetadata(bytes.toString('utf8', 0, bytesRead));
      if (metadata) items.push(path + ' — ' + [metadata.name, metadata.description].join(' · ').replace(/\s+/g, ' ').slice(0, 160));
    } finally { await handle.close(); }
  }
  return items.length ? '可选技能（按本单交付物选读）：\n' + items.join('\n') : '';
}

async function selectedAgent(turn: TurnInput, builtins: string[]) {
  const role = turn.gate.profileName ?? turn.issueLabels?.find(label => label.startsWith('role::'))?.slice(6) ??
    (turn.gate.enabledNativeTools ? 'code-delivery' : undefined);
  if (!role) return;
  const dir = join(turn.sandbox.workspaceRoot, '.claude', 'agents');
  const entries = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const file of entries) {
    if (!file.isFile() || !file.name.endsWith('.md')) continue;
    const filename = join(dir, file.name);
    const raw = await readFile(filename, 'utf8');
    const name = hubMarkdownMetadata(raw)?.name;
    if (!name || name.toLowerCase() !== role) continue;
    const header = hubFrontmatter(raw)!;
    if (header.has('extension_tools') && turn.gate.enabledNativeTools) {
      // The SDK reads only its native tools field. Expand the resolved role into the private turn copy.
      const extensions = turn.extensionTools.map(tool => 'mcp__detent__' + tool.name);
      const external = turn.externalMcpServers.flatMap(server =>
        (server.roleTools ?? []).map(tool => 'mcp__' + server.name + '__' + tool));
      header.set('tools', [...builtins, ...extensions, ...external].join(', '));
      const body = raw.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '');
      await writeFile(filename, '---\n' + header.toString() + '---\n' + body);
    }
    return name;
  }
}

const toolCallMetadata = z.object({ _meta: z.object({ 'claudecode/toolUseId': z.string().optional() }).optional() });

export class ClaudeCodeRunner implements AgentRunner {
  readonly managesTranscript = true;
  readonly executeMcpTool = executeMcpTool;
  constructor(private config: AppConfig) {}
  async triage(instructions: string, input: string, schema: Record<string, unknown>, signal: AbortSignal) {
    const { config } = this;
    await mkdir(config.ephemeralRoot, { recursive: true });
    const root = await mkdtemp(join(config.ephemeralRoot, 'triage-'));
    const controller = new AbortController();
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(config.agentTurnTimeoutMs || 120000)]);
    const abort = () => controller.abort(deadline.reason);
    deadline.addEventListener('abort', abort, { once: true });
    let transport: Awaited<ReturnType<typeof openModelTransport>> | undefined;
    try {
      deadline.throwIfAborted();
      transport = await openModelTransport(config.agentBaseUrl ?? 'https://api.anthropic.com', config.agentApiKey,
        configuredSecrets(config), config.agentModel, [], []);
      const messages = query({ prompt: input, options: { cwd: root, abortController: controller, maxTurns: 2,
        tools: [], mcpServers: {}, strictMcpConfig: true, skills: [], settingSources: [], persistSession: false,
        model: config.agentModel || undefined, systemPrompt: redactGitUrl(instructions, configuredSecrets(config)), outputFormat: { type: 'json_schema', schema },
        env: { ...transport.sdkEnv, HOME: root, PATH: process.env.PATH, CLAUDE_CONFIG_DIR: root, ANTHROPIC_BASE_URL: transport.url,
          ANTHROPIC_AUTH_TOKEN: 'detent-local', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } } });
      for await (const message of messages) if (message.type === 'result') {
        if (message.subtype === 'success' && !message.is_error) return message.structured_output ?? JSON.parse(message.result);
        const detail = message.subtype === 'success' ? message.result : message.errors.join(' ');
        throw Error('Triage ' + message.subtype + ': ' + redactGitUrl(detail, configuredSecrets(config)).slice(0, 500));
      }
      throw Error('Triage returned no structured decision');
    } finally {
      deadline.removeEventListener('abort', abort);
      transport?.close();
      await rm(root, { recursive: true, force: true });
    }
  }
  async run(t: TurnInput) {
    const { session, sandbox, gate, drainInbox } = t;
    const secrets = configuredSecrets(this.config, t.externalMcpServers);
    const redact = (value: string) => redactGitUrl(value, secrets);
    const id = session.agentSessionId!;
    const trace = new ToolTrace(t.progress, redact, sandbox.workspaceRoot);
    const tasks = new TaskProgress(t.onSubagentUpdate);
    const failed = new Set<string>();
    const planReads = new Set<string>();
    function planningReminder(id: string, name: string) {
      if (session.permissionMode !== 'plan' || gate.readonly || failed.has(id) || planReads.has(id) || planReads.size >= 12) return;
      // Successful MCP calls in plan mode have passed the read-only gate. Closing an issue is a separate decision.
      if (!['Read', 'Glob', 'Grep'].includes(name) && (!name.startsWith('mcp__') || name === 'mcp__detent__detent_close_issue')) return;
      planReads.add(id);
      if (planReads.size === 6) return '已有一轮取证。若证据足以决定本单交付路径，直接用 ExitPlanMode 提交方案。仅补查会改变本单方案或准入结论的事实。';
      if (planReads.size === 12) return '请收束调查。把后续工单各自负责的核验列为交接条件，依据现有证据用 ExitPlanMode 提交本单方案。已证实无法准入时，直接报告阻断事实。';
    }
    const calls = new Map<string, { name: string; input: unknown; parentId?: string }>();
    let messages: ReturnType<typeof query>;
    const permissions = new TurnPermissions(t, secrets, () => messages.mcpServerStatus());
    const tools = t.extensionTools.map(extension => tool(extension.name, extension.description, extension.schema, async (input, extra) => {
      const name = 'mcp__detent__' + extension.name;
      const metadata = toolCallMetadata.safeParse(extra);
      const toolUseId = metadata.data?._meta?.['claudecode/toolUseId'];
      const step = trace.handler(name, input, toolUseId);
      try {
        const output = await gate.invokeExtension(name, input, permissions.takeGrant(toolUseId, name, input));
        const text = JSON.stringify(scrubJson(output, redact));
        trace.update(step, output);
        return { content: [{ type: 'text', text: redact(text ?? '') }] };
      } catch (error) {
        const message = error instanceof ColdHold || error instanceof ToolDenied ? redact(error.message) : logError('sdk-tool', error, secrets);
        let prefix = '❌ ';
        if (error instanceof ColdHold) prefix = '';
        else if (error instanceof ToolDenied) prefix = '⛔ 已拦截：';
        trace.update(step, error instanceof ColdHold ? '⏸️ 等待审批' : message, prefix);
        failed.add(step.id);
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    }));
    const external = Object.fromEntries(t.externalMcpServers.map(({ name, type, url, headers, timeout }) =>
      [name, { type, url, headers, timeout, alwaysLoad: true }] as const));
    const disallowedTools = [
      ...(gate.readonly ? ['Edit', 'MultiEdit', 'Write'] : []),
      ...(gate.readonly || session.permissionMode === 'plan' ? ['Agent', 'Skill', 'TodoWrite'] : []),
      ...(gate.disableBash || gate.readonly || session.permissionMode === 'plan' ? ['Bash'] : []),
      'NotebookEdit', 'BashOutput', 'KillShell',
      'SlashCommand', 'WebFetch', 'WebSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
    ];
    const isolateBash = permissions.builtins.includes('Bash') && !disallowedTools.includes('Bash');
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: sandbox.agentHome,
      CLAUDE_CONFIG_DIR: join(sandbox.agentHome, '.agent'),
      TMPDIR: sandbox.rootDir,
      ...(this.config.agentModel && { ANTHROPIC_SMALL_FAST_MODEL: this.config.agentModel, CLAUDE_CODE_SUBAGENT_MODEL: this.config.agentModel }),
      CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1',
      CLAUDE_CODE_DISABLE_FILE_MENTIONS: '1',
      LANG: 'en_US.UTF-8',
      MCP_TOOL_TIMEOUT: String(this.config.agentTurnTimeoutMs || 2147483647),
      MCP_TIMEOUT: '30000',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_COUNT: '2',
      GIT_CONFIG_KEY_0: 'core.hooksPath',
      GIT_CONFIG_VALUE_0: '/dev/null',
      GIT_CONFIG_KEY_1: 'core.fsmonitor',
      GIT_CONFIG_VALUE_1: 'false',
    };
    let model: Awaited<ReturnType<typeof openModelTransport>> | undefined;
    let macTemp: string | undefined;
    let diagnostic = '';
    const transport = new AbortController();
    let interrupt: (() => void) | undefined;
    let shutdown: NodeJS.Timeout | undefined;
    try {
      let resultText: string | undefined;
      t.controller.signal.throwIfAborted();
      if (isolateBash) {
        if (process.platform === 'linux') {
          env.DETENT_TURN_WORKSPACE = sandbox.workspaceRoot;
          env.CLAUDE_CODE_SHELL_PREFIX = fileURLToPath(new URL('../bin/turn-bash.sh', import.meta.url));
        } else {
          if (process.platform !== 'darwin') throw Error('Local Bash isolation requires Linux or macOS');
          // Long paths make the SDK use a shared /tmp/claude-UID for sandboxed commands.
          macTemp = sandbox.scratchDirectory ?? await realpath(await mkdtemp('/tmp/dt-'));
        }
        const scratch = macTemp ?? join(sandbox.rootDir, 'tmp');
        env.CLAUDE_CODE_TMPDIR = scratch;
        env.XDG_CACHE_HOME = join(scratch, 'cache');
        env.npm_config_cache = join(scratch, 'npm');
        if (env.CLAUDE_CODE_SHELL_PREFIX) {
          await mkdir(scratch, { recursive: true, mode: 0o700 });
          try {
            await promisify(execFile)(env.CLAUDE_CODE_SHELL_PREFIX, ['true'], {
              cwd: sandbox.workspaceRoot, env, timeout: 3000, signal: t.controller.signal,
            });
          } catch (cause) {
            t.controller.signal.throwIfAborted();
            throw Error('Linux Bash 隔离探测失败。请检查 /usr/bin/bwrap、非特权 user namespace、容器安全策略和私有 procfs 挂载权限。', { cause });
          }
        }
      }
      model = await openModelTransport(this.config.agentBaseUrl ?? 'https://api.anthropic.com', this.config.agentApiKey, secrets, this.config.agentModel, disallowedTools, t.externalMcpServers);
      Object.assign(env, model.sdkEnv);
      env.ANTHROPIC_BASE_URL = model.url;
      env.ANTHROPIC_AUTH_TOKEN = 'detent-local';
      const hubInstructions = await extraHubInstructions(sandbox.workspaceRoot);
      // The native SDK plan workflow requires Write for its private Markdown file.
      const builtins = permissions.builtins.filter(name => !disallowedTools.includes(name));
      const appendSystemPrompt = redact([t.systemPrompt, hubInstructions].filter(Boolean).join('\n\n'));
      let permissionMode: 'default' | 'plan' | 'acceptEdits' = 'acceptEdits';
      if (gate.readonly) permissionMode = 'default';
      else if (session.permissionMode === 'plan') permissionMode = 'plan';
      let worktrees = macTemp ? await gate.writableWorktrees() : [];
      let refreshing: Promise<unknown> = Promise.resolve();
      const bashSandbox = macTemp ? {
        enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false,
        filesystem: {
          denyWrite: [sandbox.workspaceRoot, ...['.git', '.agent', '.claude', '.mcp.json'].map(name => join(sandbox.worktreeRoot ?? sandbox.workspaceRoot, '**', name))],
          allowWrite: [macTemp, ...worktrees],
          denyRead: ['/'],
          allowRead: [
            sandbox.workspaceRoot, macTemp, ...(sandbox.worktreeRoot ? [sandbox.worktreeRoot] : []),
            '/bin', '/sbin', '/usr/bin', '/usr/sbin', '/usr/lib', '/usr/lib64', '/usr/libexec', '/usr/share', '/usr/include',
            '/lib', '/lib64', '/usr/local/bin', '/usr/local/lib', '/usr/local/include', '/dev/null', '/dev/urandom', '/dev/random',
            '/etc/hosts', '/etc/resolv.conf', '/etc/nsswitch.conf', '/etc/ssl/certs', '/etc/ssl/cert.pem', '/etc/ssl/openssl.cnf',
            '/System/Library', '/Library/Apple', '/Library/Developer/CommandLineTools', '/private/var/select/sh',
            '/usr/local/Homebrew/bin', '/usr/local/Homebrew/Library/Homebrew', '/opt/homebrew/Library/Homebrew',
            ...['/opt/homebrew', '/usr/local'].flatMap(prefix => [
              'bin', 'opt', 'Cellar', 'etc/ca-certificates/cert.pem', 'etc/openssl@' + process.versions.openssl.split('.')[0] + '/openssl.cnf',
            ].map(part => join(prefix, part))),
          ],
        },
        network: { allowedDomains: [], deniedDomains: ['*'], strictAllowlist: true },
      } : undefined;
      messages = query({
        prompt: redact(t.resume || session.resetAt ? t.prompt : [
          `当前 Hub 工单 #${session.hubIssueIid}。下文是本轮任务。工作区规范和当前角色规程已加载，可以直接使用。`,
          '从与任务匹配的 skills/<name>/SKILL.md 或已知目标仓入口开始。未知入口用限定目标目录的 Glob 或 Grep 定位，已加载的规范、角色和本工单描述直接引用。',
          await openingSkills(sandbox.workspaceRoot), t.prompt,
        ].filter(Boolean).join('\n\n')),
        options: {
          hooks: {
            PreToolUse: [{ onFailure: 'block', hooks: [async (input, id, ctx) => {
              const result = await permissions.before(input, id, ctx);
              if (input.hook_event_name === 'PreToolUse') {
                const step = trace.sdkCall(input.tool_use_id, input.tool_name, input.tool_input, true);
                const policy = 'hookSpecificOutput' in result && result.hookSpecificOutput;
                if (policy && policy.hookEventName === 'PreToolUse' && policy.permissionDecision === 'deny') {
                  failed.add(step.id);
                  trace.update(step, policy.permissionDecisionReason, '⛔ 已拦截：');
                } else {
                  if (bashSandbox && input.tool_name === 'Bash') {
                    // Parallel Bash calls must apply grants in the order in which they were read.
                    const update = refreshing.then(async () => {
                      const current = await gate.writableWorktrees();
                      if (current.length === worktrees.length && current.every((dir, i) => dir === worktrees[i])) return;
                      await messages.applyFlagSettings({ sandbox: { ...bashSandbox, filesystem: {
                        ...bashSandbox.filesystem, allowWrite: [macTemp!, ...current],
                      } } });
                      worktrees = current;
                    });
                    refreshing = Promise.allSettled([update]);
                    await update;
                  }
                  trace.pending(step);
                }
              }
              return result;
            }] }],
            // Inlined skill commands have no canUseTool prompt. Run shell actions as ordinary Bash calls.
            PreSkillShellCommand: [{ onFailure: 'block', hooks: [async () => ({ hookSpecificOutput: {
              hookEventName: 'PreSkillShellCommand', permissionDecision: 'deny', permissionDecisionReason: '请使用 Bash 工具执行命令',
            } })] }],
            PermissionRequest: [{ hooks: [permissions.permissionRequest] }],
            PostToolUse: [{ hooks: [async (input) => {
              if (input.hook_event_name !== 'PostToolUse') return {};
              const step = trace.sdkCall(input.tool_use_id, input.tool_name, input.tool_input);
              await permissions.finish(input.tool_use_id, !failed.has(step.id));
              if (!failed.has(step.id)) trace.update(step, input.tool_response);
              if (input.agent_id) return {};
              if (['Write','Edit','MultiEdit','Bash'].includes(input.tool_name)) {
                try { await t.checkpointWorkspace?.(); }
                catch (error) { t.controller.abort(error); throw error; }
              }
              const reminder = planningReminder(step.id, input.tool_name);
              const items = await drainInbox?.();
              const context = [reminder, items?.length && formatInboxMessages(items, secrets)].filter(Boolean).join('\n\n');
              return context ? { hookSpecificOutput: {
                hookEventName: 'PostToolUse', additionalContext: context,
              } } : {};
            }] }],
          },
          stderr: (chunk) => {
            // The SDK joins argv verbatim. Its multiline prompt belongs to the launch
            // record, while a child error can follow that record in the same chunk.
            const record = chunk.replaceAll('--append-system-prompt ' + appendSystemPrompt, (arg, index: number) =>
              launchMarker.test(chunk.slice(0, index).split(lineBoundary).at(-1) ?? '') ? '' : arg);
            const lines = record.split(lineBoundary).filter(line => !launchMarker.test(line)).join('');
            diagnostic = redact(diagnostic + lines).slice(-2000);
          },
          cwd: sandbox.workspaceRoot,
          abortController: transport,
          env,
          permissionMode,
          resume: t.resume ? id : undefined,
          sessionId: t.resume ? undefined : id,
          settingSources: ['project'],
          managedSettings: { allowManagedHooksOnly: true },
          skills: disallowedTools.includes('Skill') ? [] : 'all',
          agent: await selectedAgent(t, builtins),
          agentProgressSummaries: true,
          sandbox: bashSandbox,
          settings: { disableSkillShellExecution: true, permissions: { ...sandbox.hubPermissions, allow: permissions.allow,
            blockReadsOutsideWorkingDirectories: true,
            blockReadsExemptPaths: [sandbox.worktreeRoot, sandbox.scratchDirectory].filter((dir): dir is string => !!dir),
          } },
          tools: builtins,
          disallowedTools,
          model: this.config.agentModel || undefined,
          maxTurns: this.config.agentMaxTurns,
          systemPrompt: { type: 'preset', preset: 'claude_code', append: appendSystemPrompt },
          mcpServers: { ...external, detent: createSdkMcpServer({ name: 'detent', tools, alwaysLoad: true,
            timeout: this.config.agentTurnTimeoutMs || 2147483647 }) },
          mcpServersDelivery: 'initialize',
          strictMcpConfig: true,
          includePartialMessages: true,
          canUseTool: async (name, input, options) => {
            const step = trace.handler(name, input, options.toolUseID);
            const result = await permissions.canUseTool(name, input, options);
            if (result?.behavior === 'deny' && !failed.has(step.id)) {
              failed.add(step.id);
              trace.update(step, result.message, '⛔ 已拦截：');
            }
            return result;
          },
        },
      });
      // Give the CLI an opportunity to persist the transcript before closing its transport.
      interrupt = () => {
        shutdown = setTimeout(() => transport.abort(), t.controller.signal.reason instanceof StopTurn ? 500 : 10000);
        void messages.interrupt().catch(error => {
          logError('agent-interrupt', error, secrets);
          transport.abort(t.controller.signal.reason);
        });
      };
      t.controller.signal.addEventListener('abort', interrupt, { once: true });
      if (t.controller.signal.aborted) interrupt();
      for await (const message of messages) {
        // An interrupted result can precede process exit. Keep the abort fallback
        // armed and drain stdout before the orchestrator removes the sandbox.
        if (t.controller.signal.aborted) continue;
        if (message.session_id !== id) throw Error('Agent session identity changed');
        if (message.type === 'assistant') {
          for (const block of message.message.content) {
            if (block.type !== 'tool_use') continue;
            calls.set(block.id, { name: block.name, input: block.input, parentId: message.parent_tool_use_id ?? undefined });
            if (message.parent_tool_use_id) {
              const step = trace.sdkCall(block.id, block.name, block.input);
              trace.attachParent(step, message.parent_tool_use_id);
            }
          }
        }
        if (message.type === 'system' && (message.subtype === 'task_started' ||
          message.subtype === 'task_progress' || message.subtype === 'task_notification')) {
          const toolId = message.tool_use_id;
          tasks.update(message, toolId ? calls.get(toolId)?.name ?? trace.lookup(toolId)?.name : undefined);
        }
        if (message.type === 'user' && Array.isArray(message.message.content)) {
          for (const block of message.message.content) {
            if (block.type !== 'tool_result') continue;
            const call = calls.get(block.tool_use_id);
            calls.delete(block.tool_use_id);
            await permissions.finish(block.tool_use_id, !block.is_error);
            if (!block.is_error) {
              if (call?.name === 'TodoWrite') {
                const parsed = todoInput.safeParse(call.input);
                if (parsed.success) t.onTodoUpdate?.(parsed.data.todos, call.parentId ?? message.parent_tool_use_id ?? undefined);
              }
              const step = trace.lookup(block.tool_use_id);
              if (step?.parentId && !failed.has(step.id)) trace.streamResult(step, block.content);
              continue;
            }
            const step = trace.lookup(block.tool_use_id) ?? (call && trace.sdkCall(block.tool_use_id, call.name, call.input));
            if (step && !failed.has(step.id)) trace.update(step, block.content, '❌ ');
          }
        }
        if (message.type === 'stream_event' && !message.parent_tool_use_id && t.appendText) {
          const fragment = textDelta.safeParse(message.event);
          if (fragment.success) t.appendText(fragment.data.delta.text);
        }
        if (message.type === 'result') {
          if (message.subtype !== 'success' || message.is_error)
            throw Error('Agent run failed: ' + message.subtype);
          resultText = message.result;
        }
      }
      t.controller.signal.throwIfAborted();
      if (resultText === undefined) throw Error('Agent ended without a result');
      return trace.redact(resultText);
    } catch (error) {
      if (t.controller.signal.reason instanceof ColdHold) throw t.controller.signal.reason;
      const original = error instanceof Error ? error.message : String(error);
      const detail = t.controller.signal.aborted || /error_max_turns|Agent ended without a result/.test(original) ? original : diagnostic.trim() || original;
      throw Error(trace.redact(detail), { cause: error });
    } finally {
      model?.close();
      clearTimeout(shutdown);
      if (interrupt) t.controller.signal.removeEventListener('abort', interrupt);
      if (macTemp && !sandbox.scratchDirectory) await rm(macTemp, { recursive: true, force: true }).catch(error => logError('bash-scratch-cleanup', error, secrets));
      trace.finish(t.controller.signal.reason instanceof ColdHold);
      if (model) console.info('[detent:turn-summary] ' + JSON.stringify({ hub: session.hubProjectId, issue: session.hubIssueIid,
        mode: gate.readonly ? 'readonly' : session.permissionMode, ...model.stats, ...trace.summary() }));
    }
  }
}

export function createAgentRunner(config: AppConfig): AgentRunner {
  return new ClaudeCodeRunner(config);
}

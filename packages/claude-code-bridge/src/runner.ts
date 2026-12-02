import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { query } from '@anthropic-ai/claude-agent-sdk';
import {
  ColdHold, ToolDenied, ToolTrace, configuredSecrets, formatInboxMessages, hubGovernancePaths, logError, openMcpTransport,
  redactGitUrl, schemas, scrubJson, toolDescriptions,
  type AgentRunner, type AppConfig, type McpCallContext, type McpTool, type ToolName, type ToolStep, type TurnInput,
} from '@detent/core';
import { z } from 'zod';
import { openModelTransport } from './model-transport.js';

const textDelta = z.object({
  type: z.literal('content_block_delta'),
  delta: z.object({ type: z.literal('text_delta'), text: z.string() }),
});

export class ClaudeCodeRunner implements AgentRunner {
  constructor(private config: AppConfig) {}
  async run(t: TurnInput) {
    const { session, sandbox, gate, drainInbox } = t;
    const secrets = configuredSecrets(this.config);
    const redact = (value: string) => redactGitUrl(value, secrets);
    const id = session.agentSessionId!;
    const trace = new ToolTrace(t.progress, redact, sandbox.workspaceRoot);
    const failed = new Set<string>();
    const calls = new Map<string, { name: string; input: unknown }>();
    const canUseTool = async (name: string, input: Record<string, unknown>, step: ToolStep) => {
      const decision = await gate.canUseTool(name, input);
      if (decision.behavior === 'deny') {
        failed.add(step.id);
        trace.update(step, decision.message, '⛔ 已拦截：');
      } else {
        trace.pending(step);
      }
      return decision;
    };
    const invoke = async (name: string, extra: McpCallContext, operation: (step: ToolStep) => Promise<unknown>) => {
      const id = extra._meta?.['claudecode/toolUseId'];
      const step = trace.handler('mcp__detent__' + name, extra.rawInput, typeof id === 'string' ? id : undefined);
      trace.pending(step);
      try {
        const output = await operation(step);
        const text = JSON.stringify(scrubJson(output, redact));
        trace.update(step, output);
        return { content: [{ type: 'text' as const, text: redact(text ?? '') }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!failed.has(step.id)) {
          const prefix = error instanceof ColdHold ? '' : error instanceof ToolDenied ? '⛔ 已拦截：' : '❌ ';
          trace.update(step, error instanceof ColdHold ? '⏸️ 等待审批' : message, prefix);
        }
        failed.add(step.id);
        if (error instanceof ColdHold || error instanceof ToolDenied)
          return { isError: true, content: [{ type: 'text' as const, text: redact(message) }] };
        throw error;
      }
    };
    const tools: McpTool[] = [
      ...(t.allowedWorkspaceTools ?? Object.keys(schemas) as ToolName[]).map((name): McpTool => ({
        name, description: toolDescriptions[name], inputSchema: schemas[name],
        handler: (input, extra) => invoke(name, extra, async step => {
          const decision = await canUseTool(name, input, step);
          if (decision.behavior === 'deny') throw new ToolDenied(decision.message);
          t.controller.signal.throwIfAborted();
          return gate.trackExecution(name, () => t.tools.invoke(name, decision.updatedInput));
        }),
      })),
      ...Array.from(gate.extensionTools, ([id, extension]): McpTool => ({
        name: extension.name, description: extension.description, inputSchema: extension.schema,
        handler: (input, extra) => invoke(extension.name, extra, () => gate.invokeExtension(id, input)),
      })),
      {
        name: 'AskUserQuestion', description: '在 GitLab 确认业务选择。优先给一项标明 (推荐) 的方案和备选方案，说明各自后果，用户可直接回复编号。',
        inputSchema: { questions: z.array(z.object({
          question: z.string(), options: z.array(z.object({ label: z.string(), description: z.string() })).optional(),
        })).min(1) },
        handler: (input, extra) => invoke('AskUserQuestion', extra, async step => {
          const decision = await canUseTool('AskUserQuestion', input, step);
          if (decision.behavior === 'deny') throw new ToolDenied(decision.message);
          return decision.updatedInput.answers;
        }),
      },
    ];
    const registeredMcp = new Set(tools.map(tool => 'mcp__detent__' + tool.name));
    const builtins = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'AskUserQuestion'];
    const disallowedTools = [
      ...(gate.readonly ? ['Edit', 'Write'] : []),
      ...(gate.disableBash || gate.readonly || session.permissionMode === 'plan' ? ['Bash'] : []),
      'Task', 'MultiEdit', 'NotebookEdit', 'ExitPlanMode', 'BashOutput', 'KillShell',
      'SlashCommand', 'TodoWrite', 'WebFetch', 'WebSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
    ];
    const isolateBash = this.config.sandboxIsolation !== 'none' && !disallowedTools.includes('Bash');
    if (isolateBash && this.config.sandboxIsolation === 'bwrap' && process.platform !== 'linux')
      throw Error('DETENT_SANDBOX_ISOLATION=bwrap requires Linux');
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: sandbox.agentHome,
      CLAUDE_CONFIG_DIR: join(sandbox.agentHome, '.agent'),
      TMPDIR: sandbox.rootDir,
      ...(this.config.agentModel && { ANTHROPIC_SMALL_FAST_MODEL: this.config.agentModel, CLAUDE_CODE_SUBAGENT_MODEL: this.config.agentModel }),
      CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: '1',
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
    let mcp: Awaited<ReturnType<typeof openMcpTransport>> | undefined;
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
          macTemp = await realpath(await mkdtemp('/tmp/dt-'));
        }
        const scratch = macTemp ?? join(sandbox.rootDir, 'tmp');
        env.CLAUDE_CODE_TMPDIR = scratch;
        env.XDG_CACHE_HOME = join(scratch, 'cache');
        env.npm_config_cache = join(scratch, 'npm');
      }
      mcp = await openMcpTransport(tools, secrets);
      secrets.push(mcp.token);
      model = await openModelTransport(this.config.agentBaseUrl ?? 'https://api.anthropic.com', this.config.agentApiKey, secrets, this.config.agentModel, disallowedTools);
      env.ANTHROPIC_BASE_URL = model.url;
      env.ANTHROPIC_AUTH_TOKEN = 'detent-local';
      const hubInstructions = await readFile(join(sandbox.workspaceRoot, 'AGENT.md'), 'utf8').catch(error => {
        if (error.code === 'ENOENT') return '';
        throw error;
      });
      const appendSystemPrompt = redact([t.systemPrompt, hubInstructions].filter(Boolean).join('\n\n'));
      const messages = query({
        prompt: redact(t.prompt),
        options: {
          hooks: {
            PreToolUse: [{ hooks: [async (input) => {
              if (input.hook_event_name === 'PreToolUse') {
                trace.sdkCall(input.tool_use_id, input.tool_name, input.tool_input, true);
              }
              return {};
            }] }],
            PostToolUse: [{ hooks: [async (input) => {
              if (input.hook_event_name === 'PostToolUse') {
                const step = trace.sdkCall(input.tool_use_id, input.tool_name, input.tool_input);
                if (!failed.has(step.id)) trace.update(step, input.tool_response);
              }
              const items = await drainInbox?.();
              return items?.length ? { hookSpecificOutput: {
                hookEventName: 'PostToolUse', additionalContext: formatInboxMessages(items, secrets),
              } } : {};
            }] }],
          },
          stderr: (chunk) => {
            // The SDK joins argv verbatim. Its multiline prompt belongs to the launch
            // record, while a child error can follow that record in the same chunk.
            const record = chunk.replaceAll('--append-system-prompt ' + appendSystemPrompt, (arg, index: number) =>
              /Spawning Claude Code(?: \(custom\)| process| native binary)?:[^\r\n]*$/.test(chunk.slice(0, index)) ? '' : arg);
            const lines = record.replace(/^.*Spawning Claude Code(?: \(custom\)| process| native binary)?:[^\r\n]*(?:\r\n?|\n|$)/gm, '');
            diagnostic = redact(diagnostic + lines).slice(-2000);
          },
          cwd: sandbox.workspaceRoot,
          abortController: transport,
          env,
          permissionMode: gate.readonly ? 'default' : session.permissionMode,
          resume: t.resume ? id : undefined,
          sessionId: t.resume ? undefined : id,
          settingSources: [],
          sandbox: macTemp ? {
            enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: false, allowUnsandboxedCommands: false,
            filesystem: {
              denyWrite: [...hubGovernancePaths, '**/.git', '**/.agent', '**/.mcp.json'].map(name => join(sandbox.workspaceRoot, name)),
              allowWrite: [macTemp],
              denyRead: ['/'],
              allowRead: [
                sandbox.workspaceRoot, macTemp,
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
            network: { allowedDomains: ['*'] },
          } : undefined,
          // Route even SDK-default read permissions through Detent's workspace checks.
          settings: { permissions: { ask: builtins, blockReadsOutsideWorkingDirectories: true } },
          tools: builtins,
          disallowedTools,
          // Each registered Detent handler calls canUseTool itself, including AskUserQuestion.
          allowedTools: ['mcp__detent'],
          model: this.config.agentModel || undefined,
          maxTurns: this.config.agentMaxTurns,
          systemPrompt: { type: 'preset', preset: 'claude_code', append: appendSystemPrompt },
          mcpServers: { detent: { type: 'http', url: mcp.url, headers: { Authorization: 'Bearer ' + mcp.token } } },
          strictMcpConfig: true,
          includePartialMessages: true,
          // Each registered MCP handler authorizes its parsed input exactly once.
          canUseTool: (name, input, { toolUseID }) => registeredMcp.has(name)
            ? Promise.resolve({ behavior: 'allow', updatedInput: input })
            : canUseTool(name, input, trace.handler(name, input, toolUseID)),
        },
      });
      // Give the CLI an opportunity to persist the transcript before closing its transport.
      interrupt = () => {
        shutdown = setTimeout(() => transport.abort(), t.controller.signal.reason instanceof ColdHold ? 500 : 10000);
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
          for (const block of message.message.content)
            if (block.type === 'tool_use') calls.set(block.id, { name: block.name, input: block.input });
        }
        if (message.type === 'user' && Array.isArray(message.message.content)) {
          for (const block of message.message.content) {
            if (block.type !== 'tool_result') continue;
            const call = calls.get(block.tool_use_id);
            calls.delete(block.tool_use_id);
            if (call && builtins.includes(call.name)) gate.recordToolResult(call.name, !!block.is_error);
            if (!block.is_error) continue;
            const step = trace.lookup(block.tool_use_id) ?? (call && trace.sdkCall(block.tool_use_id, call.name, call.input));
            if (step && !failed.has(step.id)) trace.update(step, block.content, '❌ ');
          }
        }
        if (message.type === 'stream_event' && t.appendText) {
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
      throw Error(trace.redact(detail));
    } finally {
      model?.close();
      clearTimeout(shutdown);
      if (interrupt) t.controller.signal.removeEventListener('abort', interrupt);
      try {
        await mcp?.close();
      } finally {
        if (macTemp) await rm(macTemp, { recursive: true, force: true }).catch(error => logError('bash-scratch-cleanup', error, secrets));
        trace.finish(t.controller.signal.reason instanceof ColdHold);
      }
    }
  }
}

export function createAgentRunner(config: AppConfig): AgentRunner {
  return new ClaudeCodeRunner(config);
}

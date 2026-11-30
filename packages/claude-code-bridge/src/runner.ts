import buffer from 'node:buffer';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-code';
import {
  ColdHold, ToolDenied, ToolTrace, configuredSecrets, formatInboxMessages, logError, openMcpTransport,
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
    const canUseTool = async (name: string, input: Record<string, unknown>, step = trace.handler(name, input)) => {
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
          return t.tools.invoke(name, decision.updatedInput);
        }),
      })),
      ...Array.from(gate.extensionTools, ([id, extension]): McpTool => ({
        name: extension.name, description: extension.description, inputSchema: extension.schema,
        handler: (input, extra) => invoke(extension.name, extra, () => gate.invokeExtension(id, input)),
      })),
      {
        name: 'AskUserQuestion', description: '在 GitLab 询问缺失的关键信息，等待用户直接回复。',
        inputSchema: { questions: z.array(z.object({ question: z.string() })).min(1) },
        handler: (input, extra) => invoke('AskUserQuestion', extra, async step => {
          const decision = await canUseTool('AskUserQuestion', input, step);
          if (decision.behavior === 'deny') throw new ToolDenied(decision.message);
          return decision.updatedInput.answers;
        }),
      },
    ];
    const disallowedTools = [
      ...(gate.readonly ? ['Edit', 'Write'] : []),
      ...(gate.disableBash || gate.readonly || session.permissionMode === 'plan' ? ['Bash'] : []),
      'Task', 'MultiEdit', 'NotebookEdit', 'ExitPlanMode', 'BashOutput', 'KillShell',
      'SlashCommand', 'TodoWrite', 'WebFetch', 'WebSearch', 'ListMcpResourcesTool', 'ReadMcpResourceTool',
    ];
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
    let diagnostic = '';
    const transport = new AbortController();
    let interrupt: (() => void) | undefined;
    let shutdown: NodeJS.Timeout | undefined;
    try {
      let resultText: string | undefined;
      t.controller.signal.throwIfAborted();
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
            PreToolUse: [{ hooks: [async (input, toolUseID) => {
              if (input.hook_event_name === 'PreToolUse') {
                trace.sdkCall(toolUseID, input.tool_name, input.tool_input, true);
              }
              return {};
            }] }],
            PostToolUse: [{ hooks: [async (input, toolUseID) => {
              if (input.hook_event_name === 'PostToolUse') {
                const step = trace.sdkCall(toolUseID, input.tool_name, input.tool_input);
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
              /Spawning Claude Code (?:process|native binary):[^\r\n]*$/.test(chunk.slice(0, index)) ? '' : arg);
            const lines = record.replace(/^.*Spawning Claude Code (?:process|native binary):[^\r\n]*(?:\r\n?|\n|$)/gm, '');
            diagnostic = redact(diagnostic + lines).slice(-2000);
          },
          // Claude Code 1.x probes the retired SlowBuffer prototype at startup.
          // Supply the alias only inside its child process on newer Node runtimes.
          executableArgs:
            'SlowBuffer' in buffer
              ? []
              : [
                  '--import',
                  'data:text/javascript,import buffer from "node:buffer"%3Bbuffer.SlowBuffer=buffer.Buffer',
                ],
          cwd: sandbox.workspaceRoot,
          abortController: transport,
          env,
          permissionMode: gate.readonly ? 'default' : session.permissionMode,
          resume: t.resume ? id : undefined,
          extraArgs: {
            'setting-sources': 'user',
            // Route even SDK-default read permissions through Detent's workspace checks.
            settings: JSON.stringify({ permissions: { ask: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'] } }),
            ...(!t.resume ? { 'session-id': id } : {}),
          },
          disallowedTools,
          // Each registered Detent handler calls canUseTool itself, including AskUserQuestion.
          allowedTools: ['mcp__detent'],
          model: this.config.agentModel || undefined,
          maxTurns: this.config.agentMaxTurns,
          appendSystemPrompt,
          mcpServers: { detent: { type: 'http', url: mcp.url, headers: { Authorization: 'Bearer ' + mcp.token } } },
          strictMcpConfig: true,
          includePartialMessages: true,
          // Extension authorization runs with parsed inputs in the MCP handler, once per invocation.
          canUseTool: (name, input) => gate.extensionTools.has(name)
            ? Promise.resolve({ behavior: 'allow', updatedInput: input })
            : canUseTool(name, input),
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
      await mcp?.close();
      trace.finish(t.controller.signal.reason instanceof ColdHold);
    }
  }
}

export function createAgentRunner(config: AppConfig): AgentRunner {
  return new ClaudeCodeRunner(config);
}

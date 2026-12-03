import type { PermissionPromptHint } from '@detent/core';
import { randomUUID } from 'node:crypto';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

// Drive a single tool call through the registered SDK hooks in tests with a scripted query.
export async function sdkPermission(options: Options, name: string, input: Record<string, unknown>, id: string, hint?: PermissionPromptHint) {
  const ctx = { signal: options.abortController!.signal };
  const base = { session_id: 'session', cwd: options.cwd!, transcript_path: '', tool_name: name, tool_input: input };
  const before = await options.hooks!.PreToolUse![0].hooks[0]({ ...base, hook_event_name: 'PreToolUse', tool_use_id: id }, id, ctx);
  const policy = 'hookSpecificOutput' in before && before.hookSpecificOutput;
  if (policy && policy.hookEventName === 'PreToolUse') {
    if (policy.permissionDecision === 'deny') return { behavior: 'deny', message: policy.permissionDecisionReason } as const;
    if (policy.permissionDecision === 'ask') {
      const [, result] = await Promise.all([
        options.hooks!.PermissionRequest![0].hooks[0]({ ...base, hook_event_name: 'PermissionRequest' }, id, ctx),
        options.canUseTool!(name, input, { ...ctx, ...hint, requestId: id, toolUseID: id }),
      ]);
      return result;
    }
  }
  return { behavior: 'allow', updatedInput: input } as const;
}

export async function turnMcpClient(options: Options) {
  const server = options.mcpServers?.detent;
  if (server?.type !== 'sdk') throw Error('Expected an SDK-hosted Detent server');
  const client = new Client({ name: 'detent-test', version: '1' });
  const [caller, host] = InMemoryTransport.createLinkedPair();
  await server.instance.connect(host);
  await client.connect(caller);
  return {
    async list() { return (await client.listTools()).tools.map(tool => tool.name); },
    async call(name: string, input: Record<string, unknown>, id = randomUUID() as string) {
      const decision = await sdkPermission(options, 'mcp__detent__' + name, input, id);
      if (decision?.behavior !== 'allow') throw Error(decision?.message);
      const reply = await client.callTool({ name, arguments: input, _meta: id ? { 'claudecode/toolUseId': id } : undefined });
      if (reply.isError) throw Error(JSON.stringify(reply.content));
      return reply;
    },
  };
}

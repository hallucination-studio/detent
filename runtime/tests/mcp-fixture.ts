import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createRuntimeMcpTools } from '../src/index.js';

export const names = ['archive_liquid_artifact', 'read_task_context', 'reconcile_and_read_receipt',
  'request_grant_and_execute', 'verify_effect'];

export async function connect(options: Parameters<typeof createRuntimeMcpTools>[0]) {
  const api = await createRuntimeMcpTools(options);
  const server = api.tools();
  const client = new Client({ name: 'offline', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  return {
    api, client,
    async call(name: string, args: Record<string, unknown> = {}) {
      const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
      const text = (response.content as { text: string }[])[0].text;
      return response.isError ? { error: text } : JSON.parse(text);
    },
    async [Symbol.asyncDispose]() { await client.close(); await server.close(); api.dispose(); },
  };
}

export function stream(call?: { name: string; args: unknown }) {
  const events = [
    { type: 'message_start', message: { id: randomUUID(), model: 'deepseek-v4-flash',
      usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: call
      ? { type: 'tool_use', id: randomUUID(), name: call.name, input: {} } : { type: 'text', text: 'OK' } },
    ...(call ? [{ type: 'content_block_delta', index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.args) } }] : []),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

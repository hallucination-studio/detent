import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { openMcpTransport } from '../src/agent/mcp-transport.js';

it('serves authenticated stateless MCP, validates and normalizes inputs, and closes open connections', async () => {
  const handler = vi.fn(async (input: object) => ({ content: [{ type: 'text' as const, text: JSON.stringify(input) }] }));
  const tool = { name: 'ask', description: 'Ask', inputSchema: {
    questions: z.array(z.object({ question: z.string().trim().min(1) })).min(1),
    limit: z.number().int().positive().default(2),
  }, handler };
  const mcp = await openMcpTransport([tool], []);
  const post = (body: object, url = mcp.url, token = mcp.token) => fetch(url, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const rpc = async (method: string, params?: object) => (await post({ jsonrpc: '2.0', id: 'req', method, params })).json();
  try {
    expect((await post({}, mcp.url, 'wrong')).status).toBe(401);
    expect((await post({}, mcp.url + '/other')).status).toBe(404);
    expect(await rpc('initialize', { protocolVersion: '2025-06-18' })).toMatchObject({
      jsonrpc: '2.0', id: 'req', result: { protocolVersion: '2025-06-18', capabilities: { tools: {} } },
    });
    expect((await post({ jsonrpc: '2.0', method: 'notifications/initialized' })).status).toBe(202);
    expect(await rpc('ping')).toMatchObject({ result: {} });
    expect(await rpc('tools/list')).toMatchObject({ result: { tools: [{ name: 'ask', inputSchema: {
      required: ['questions'], properties: {
        questions: { type: 'array', minItems: 1, items: { type: 'object', required: ['question'] } },
        limit: { type: 'integer', exclusiveMinimum: 0 },
      },
    } }] } });
    expect(await rpc('tools/call', { name: 'ask', arguments: { questions: [] } })).toMatchObject({ error: { code: -32602 } });
    expect(handler).not.toHaveBeenCalled();
    const raw = { questions: [{ question: ' Target? ' }] };
    const parsed = { questions: [{ question: 'Target?' }], limit: 2 };
    const meta = { 'example/toolUseId': 'tool-1' };
    expect(await rpc('tools/call', { name: 'ask', arguments: raw, _meta: meta })).toMatchObject({
      result: { content: [{ type: 'text', text: JSON.stringify(parsed) }] },
    });
    expect(handler).toHaveBeenCalledExactlyOnceWith(parsed, { rawInput: raw, _meta: meta });
  } finally {
    await mcp.close();
  }
  await expect(rpc('ping')).rejects.toThrow();
});

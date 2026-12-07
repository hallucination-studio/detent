import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '@detent/core';
import { expect, it, vi } from 'vitest';
import { openModelTransport } from '../src/model-transport.js';

it('uses a complete top-level tool list on compatible gateways when SDK tools change on resume', async () => {
  for (const [base, expected] of [
    ['https://gateway.invalid/anthropic', { CLAUDE_CODE_MODEL_CAPABILITIES: '-mid_conv_tool_change' }],
    ['https://api.anthropic.com', {}],
  ] as const) {
    const proxy = await openModelTransport(base, '', []);
    try { expect(proxy.sdkEnv).toEqual(expected); } finally { proxy.close(); }
  }
});

it('overrides SDK models for messages and token counts only when configured', async () => {
  const requests: { path?: string; model: string; tools: unknown[] }[] = [];
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const { model, tools } = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ path: req.url, model, tools });
    res.end('{}');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  try {
    const base = 'http://127.0.0.1:' + (upstream.address() as AddressInfo).port;
    const routes = [['/v1/messages', 'claude-sonnet-4'], ['/v1/messages/count_tokens', 'claude-3-5-haiku-latest']];
    for (const override of [undefined, 'custom-gateway-model-v1']) {
      const config = loadConfig({ AGENT_MODEL: override });
      const proxy = await openModelTransport(base, '', [], config.agentModel, ['Task'], [{ name: 'inventory', type: 'http', url: base, allowedTools: ['list'] }]);
      try {
        for (const [path, model] of routes) {
          const response = await fetch(proxy.url + path, { method: 'POST', headers: { authorization: 'Bearer detent-local' },
            body: JSON.stringify({ model, messages: [], tools: [{ name: 'Task' }, { name: 'Read' }, { name: 'mcp__inventory__list' }, { name: 'mcp__inventory__delete' }] }) });
          expect(response.status).toBe(200);
          expect(requests.at(-1)).toEqual({ path, model: override ?? model, tools: [{ name: 'Read' }, { name: 'mcp__inventory__list' }] });
        }
      } finally { proxy.close(); }
    }
  } finally { upstream.close(); upstream.closeAllConnections(); }
});

it('returns bounded redacted model errors even if the upstream keeps the error stream open', async () => {
  const secret = 'model-secret';
  const upstream = createServer((_req, res) => {
    res.writeHead(429, { 'Retry-After': '12' }).write('quota exceeded: ' + secret + '\n' + 'x'.repeat(4096));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const proxy = await openModelTransport('http://127.0.0.1:' + (upstream.address() as AddressInfo).port, secret, []);
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const res = await fetch(proxy.url + '/v1/messages', {
      method: 'POST', headers: { Authorization: 'Bearer detent-local' }, body: '{}', signal: AbortSignal.timeout(3000),
    });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('12');
    const body = await res.text();
    expect(body).toContain('Model HTTP 429: quota exceeded: ***');
    expect(body.length).toBeLessThan(330);
    expect(proxy.stats).toMatchObject({ modelCalls: 1, usageReports: 0, inputTokens: 0 });
    expect(body).not.toContain(secret);
    expect(logs).toHaveBeenCalledWith(expect.stringContaining('[detent:model-transport] Model HTTP 429 quota exceeded: ***'));
    expect(logs.mock.calls.flat().join(' ')).not.toContain(secret);
  } finally {
    logs.mockRestore();
    proxy.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

it('estimates unsupported token counts and preserves main request errors and meaningful message blocks', async () => {
  const upstreamBodies: unknown[] = [];
  const headers: unknown[] = [];
  const keys: string[][] = [];
  let status = 400;
  const upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString());
    upstreamBodies.push(body.messages);
    headers.push(req.headers['anthropic-beta']);
    keys.push(Object.keys(body));
    res.writeHead(status).end('InvalidParameter: gateway-secret');
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const proxy = await openModelTransport('http://127.0.0.1:' + (upstream.address() as AddressInfo).port, 'gateway-secret', []);
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  const text = { type: 'text', text: '具体要求', cache_control: { type: 'ephemeral' } };
  const tool = { type: 'tool_result', tool_use_id: 't1', content: '' };
  const post = (path: string) => fetch(proxy.url + '/v1/messages' + path, { method: 'POST',
    headers: { authorization: 'Bearer detent-local', 'anthropic-beta': 'experimental' },
    body: JSON.stringify({ context_management: {}, messages: [{ role: 'user', content: [null, {}, { type: 'text', text: '' }, tool, text] }] }) });
  try {
    for (status of [400, 404, 405, 501]) {
      const response = await post('/count_tokens?beta=true');
      expect(response.status).toBe(200);
      const { input_tokens } = await response.json();
      expect(Number.isSafeInteger(input_tokens) && input_tokens > 0).toBe(true);
    }
    expect(logs).not.toHaveBeenCalled();
    status = 400;
    const response = await post('');
    expect(response.status).toBe(400);
    expect(await response.text()).toContain('InvalidParameter: ***');
    expect(upstreamBodies.at(-1)).toEqual([{ role: 'user', content: [tool, text] }]);
    expect(headers.every(value => value === undefined)).toBe(true);
    expect(keys.at(-1)).toEqual(['messages']);
    expect(logs.mock.calls.flat().join(' ')).toContain('tool_result');
    expect(logs.mock.calls.flat().join(' ')).not.toContain(text.text);
    expect(logs.mock.calls.flat().join(' ')).toContain('Model HTTP 400');
    expect(logs.mock.calls.flat().join(' ')).not.toContain('gateway-secret');
    status = 403;
    expect((await post('/count_tokens')).status).toBe(403);
  } finally {
    logs.mockRestore();
    proxy.close();
    upstream.closeAllConnections();
    await new Promise<void>(resolve => upstream.close(() => resolve()));
  }
});

it('measures streamed Messages usage once and excludes token-count requests', async () => {
  const stream = [
    'event: message_start', 'data: {"type":"message_start","message":{"usage":{"input_tokens":8,"cache_read_input_tokens":12,"cache_creation_input_tokens":0,"output_tokens":1}}}', '',
    'event: content_block_delta', 'data: ' + 'x'.repeat(150_000), '',
    'event: content_block_delta', 'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"ok"}}', '',
    'event: message_delta', 'data: {"type":"message_delta","usage":{"output_tokens":3}}', '',
    'event: message_delta', 'data: {"type":"message_delta","usage":{"output_tokens":7}}', '', '',
  ].join('\r\n');
  const upstream = createServer((req, res) => {
    if (req.url?.includes('count_tokens')) { res.end('{"input_tokens":999}'); return; }
    if (req.url?.endsWith('?json')) { res.end(JSON.stringify({ usage: { input_tokens: 13, output_tokens: 2 } })); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(stream.slice(0, 43));
    setImmediate(() => res.end(stream.slice(43)));
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  const proxy = await openModelTransport('http://127.0.0.1:' + (upstream.address() as AddressInfo).port, '', []);
  try {
    for (const path of ['/v1/messages/count_tokens', '/v1/messages']) {
      const response = await fetch(proxy.url + path, { method: 'POST', headers: { authorization: 'Bearer detent-local' }, body: '{}' });
      const body = await response.text();
      if (path === '/v1/messages') expect(body).toBe(stream);
    }
    expect(proxy.stats).toMatchObject({ modelCalls: 1, connections: 1, firstBytes: 1, firstTokens: 1, cacheCreationReports: 1, cacheCreationTokens: 0, usageReports: 1, inputTokens: 8, cacheReadTokens: 12, outputTokens: 7 });
    expect(proxy.stats.connectMs).toBeGreaterThanOrEqual(0);
    expect(proxy.stats.firstByteMs).toBeGreaterThanOrEqual(proxy.stats.connectMs);
    expect(proxy.stats.modelMs).toBeGreaterThanOrEqual(proxy.stats.firstTokenMs);
    expect(proxy.stats.firstTokenMs).toBeGreaterThanOrEqual(proxy.stats.firstByteMs);
    const json = await fetch(proxy.url + '/v1/messages?json', { method: 'POST', headers: { authorization: 'Bearer detent-local' }, body: '{}' });
    await json.text();
    expect(proxy.stats).toMatchObject({ modelCalls: 2, firstTokens: 1, cacheCreationReports: 1, usageReports: 2, inputTokens: 21, cacheReadTokens: 12, outputTokens: 9 });
  } finally { proxy.close(); upstream.close(); upstream.closeAllConnections(); }
});

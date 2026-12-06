import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '@detent/core';
import { expect, it, vi } from 'vitest';
import { openModelTransport } from '../src/model-transport.js';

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

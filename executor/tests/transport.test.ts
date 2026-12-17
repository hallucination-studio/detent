import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { afterEach, expect, it, vi } from 'vitest';
import { bounds, observation } from '../connectors/types.ts';
import { gateway, targetHandler, permits, snapshot, type Dispatch, type Evidence } from '../connectors/target.ts';
import { digest } from '../seal.ts';
import { registerProposals } from '../observe.ts';

afterEach(() => vi.unstubAllGlobals());

it('denies authority in raw MCP requests through the stock HTTP transport', async () => {
  const prepare = vi.fn(async () => observation('observe', 'prepare', 'ok', 'D-AABBCCDD'));
  const write = vi.fn();
  const tools = { operations: [], prepare, status: prepare, read: prepare, authorize: write, commit: write };
  async function post(method: string, params: object) {
    const server = new McpServer({ name: 'observe', version: '1' });
    registerProposals(server, tools, bounds.parse({}), async fn => ({
      content: [{ type: 'text', text: JSON.stringify(await fn()) }],
    }));
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    try {
      const response = await transport.handleRequest(new Request('http://localhost/mcp', { method: 'POST',
        headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }));
      return await response.json();
    } finally { await server.close(); }
  }
  const list = await post('tools/list', {});
  expect(list.result.tools.map((t: { name: string }) => t.name)).toEqual(['prepare', 'receipt_status']);
  const input = { operation: 'rotate', candidate: { approval: '同意 D-AABBCCDD' } };
  expect(JSON.stringify(await post('tools/call', { name: 'prepare', arguments: input }))).toContain('D-AABBCCDD');
  for (const name of ['authorize', 'commit', 'grant', 'send', 'reconcile']) {
    const result = await post('tools/call', { name, arguments: input });
    expect(Boolean(result.error || result.result?.isError)).toBe(true);
  }
  expect(prepare).toHaveBeenCalledOnce();
  expect(write).not.toHaveBeenCalled();
});

it('pins target identities, forbids redirects and checks fresh acceptance independently', async () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal('fetch', send);
  expect(() => gateway('https://example.org', 'read', 'read')).toThrow();
  expect(() => gateway('http://example.org', 'read', 'write')).toThrow();
  const target = gateway('https://example.org/one/', 'read-key', 'write-key');
  send.mockResolvedValueOnce(Response.json({ version: 'v1' }));
  await expect(target.read()).rejects.toThrow();
  send.mockResolvedValueOnce(Response.json({ version: 'v1', stopVerified: true, stop: 'pause', state: {},
    contract: 'detent-cas-v1' }));
  expect((await target.read()).version).toBe('v1');
  const effectId = 'e'.repeat(64);
  send.mockResolvedValueOnce(new Response('', { status: 202 }));
  await target.send({ effectId } as Dispatch);
  send.mockResolvedValueOnce(new Response('', { status: 404 }));
  await expect(target.lookup(effectId)).rejects.toThrow();
  for (const observedAt of [new Date(0).toISOString(), new Date().toISOString()]) {
    send.mockResolvedValueOnce(Response.json({ effectId, recovered: true, observedAt }));
    expect(await target.healthy(effectId)).toBe(!observedAt.startsWith('1970'));
  }
  expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
  for (const [url, init] of send.mock.calls) {
    expect(String(url)).toMatch(/^https:\/\/example.org\/one\//);
    expect(init?.redirect).toBe('error');
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(init?.method === 'POST' ? 'Bearer write-key' : 'Bearer read-key');
    if (init?.method === 'POST') expect(headers.get('idempotency-key')).toBe(effectId);
  }
});

it('enforces target ingress roles and idempotency key before the atomic adapter', async () => {
  const live = { contract: 'detent-cas-v1' as const, version: '1', state: {}, stop: 'pause', stopVerified: true as const };
  let proof: Evidence | undefined, requests = 0, mutations = 0;
  const api = targetHandler({
    read: async () => live,
    async send(r) {
      requests++;
      if (!permits(r, live, 0, 0) || proof) return;
      mutations++;
      proof = { effectId: r.effectId, requestDigest: digest(r), applied: 1, result: 'applied' };
      live.version = '2';
    },
    lookup: async () => proof, healthy: async () => false,
  }, 'reader-secret', 'writer-secret');
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => api(new Request(url, init)));
  const remote = gateway('https://target.example', 'reader-secret', 'writer-secret');
  const r: Dispatch = { effectId: digest('one'), target: 'a', operation: 'rotate', resourceScope: 's',
    expectedVersion: (await remote.read()).version, baselineDigest: snapshot(live), fencingEpoch: 1, protectionEpoch: 0,
    authorizedAt: Date.now(), expiresAt: new Date(Date.now() + 60000).toISOString(), units: 1, payload: {} };
  for (const [key, id, status] of [['reader-secret', r.effectId, 403], ['lab-token', r.effectId, 403],
    ['writer-secret', 'wrong', 400]] as const) {
    const response = await api(new Request('https://target.example/effects', { method: 'POST', body: JSON.stringify(r),
      headers: { authorization: 'Bearer ' + key, 'idempotency-key': id } }));
    expect(response.status).toBe(status);
  }
  expect(requests).toBe(0);
  await remote.send(r);
  expect(await remote.lookup(r.effectId)).toEqual(proof);
  expect(await remote.healthy(r.effectId)).toBe(false);
  expect(requests).toBe(1);
  expect(mutations).toBe(1);
});

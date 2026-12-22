import { scratch } from './fixtures.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createArtifactProxyHandler, startArtifactProxy } from '../../executor/lab/artifact-proxy.ts';
import type { MysqlWebhookInbox } from '../../executor/relay/control-plane.ts';
import { buildLinuxContainerArgs, linuxContainerEntry } from '../../runtime/src/index.ts';
import { createChannelEngine, type ChannelEngineOptions } from '../engine.ts';
const cleanup: (() => unknown)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function engine(options: Partial<ChannelEngineOptions>) {
  const instance = createChannelEngine({
    channel: 'im', permissionDomain: 'ops', handleInboxItem: vi.fn(), deliverOutboxItem: vi.fn(),
    handleWakeup: vi.fn(), ...options,
  });
  cleanup.push(instance.close);
  return instance;
}

it('shares the inbox bound across kicks, serializes a thread and waits for claimed work on shutdown', async () => {
  const items = ['a', 'b', 'a', 'c', 'd'].map((threadId, i) => ({
    eventKey: String(i), payload: { kind: 'im', message: { workspaceId: 'w', threadId, i } },
  }));
  const gates = items.map(() => Promise.withResolvers<void>());
  const started: number[] = [];
  const inbox = { claimNext: async () => items.shift(), markDone: vi.fn(), markFailed: vi.fn() };
  const worker = engine({
    inbox: inbox as unknown as MysqlWebhookInbox, maxConcurrentInbox: 3,
    async handleInboxItem(raw) {
      const { i } = (raw as { message: { i: number } }).message;
      started.push(i);
      await gates[i].promise;
    },
  });
  cleanup.push(() => { for (const gate of gates) gate.resolve(); });
  const done = worker.drainInbox();
  expect(worker.drainInbox()).toBe(done);
  await vi.waitFor(() => expect(started).toEqual([0, 1]));
  gates[1].resolve();
  await vi.waitFor(() => expect(started).toEqual([0, 1, 3]));
  gates[0].resolve();
  await vi.waitFor(() => expect(started).toHaveLength(5));
  expect(started.slice(3).sort()).toEqual([2, 4]);
  const closed = vi.fn();
  const stopping = worker.close().then(closed);
  await Promise.resolve();
  expect(closed).not.toHaveBeenCalled();
  for (const gate of gates) gate.resolve();
  await stopping;
  expect(await done).toBe(5);
  expect(inbox.markDone).toHaveBeenCalledTimes(5);
  expect(inbox.markFailed).not.toHaveBeenCalled();
});

it('restricts artifact methods, origins, headers, redirects, bytes and time', async () => {
  await expect(startArtifactProxy({ socketPath: 'relative', allowedOrigins: [] })).rejects.toThrow('INVALID_PROXY_CONFIG');
  const send = vi.fn<typeof fetch>(async (_url, init) => new Response(init?.method === 'HEAD' ? null : 'ok'));
  const handle = createArtifactProxyHandler({ allowedOrigins: ['http://mirror.test'], maxBytes: 3, idleTimeoutMs: 200, fetch: send });
  async function proxyRequest(method: string, url = 'http://mirror.test/a') {
    const req = { method, url, headers: { cookie: 'private', authorization: 'secret' } } as IncomingMessage;
    const res = Object.assign(new PassThrough(), {
      statusCode: 200, headersSent: false, setHeader: vi.fn(),
      writeHead(code: number) { this.statusCode = code; this.headersSent = true; return this; },
    });
    res.resume();
    await handle(req, res as unknown as ServerResponse);
    return res.statusCode;
  }
  for (const method of ['POST', 'PUT', 'DELETE', 'PATCH', 'CONNECT']) expect(await proxyRequest(method)).toBe(405);
  for (const url of ['http://mirror.test.fake/a', 'http://mirror.test:8080', 'http://x@mirror.test/a', '/relative']) {
    expect(await proxyRequest('GET', url)).toBe(403);
  }
  expect(send).not.toHaveBeenCalled();
  for (const method of ['GET', 'HEAD']) expect(await proxyRequest(method)).toBe(200);
  for (const [, init] of send.mock.calls) {
    expect(init?.headers).toBeUndefined();
    expect(init?.redirect).toBe('manual');
  }
  send.mockResolvedValueOnce(Response.redirect('http://elsewhere.test'));
  expect(await proxyRequest('GET')).toBe(403);
  send.mockResolvedValueOnce(new Response('oversize'));
  expect(await proxyRequest('GET')).toBe(413);
  send.mockImplementationOnce(async (_, init) => new Promise((_, reject) =>
    init?.signal?.addEventListener('abort', () => reject(Error('timeout')))));
  expect(await proxyRequest('GET')).toBe(504);
});

it('mounts an operator DSH bundle read-only and forwards only through the loopback relay', async () => {
  const root = scratch();
  const spec = { workspace: root, sessionHome: root, tmpDir: root, instructions: root, readonlyPaths: [],
    patches: [], labImage: 'golang:1.23' };
  const config = { dshHostDir: root, artifactRelayPath: '/launch/relay' };
  const args = buildLinuxContainerArgs(spec, config);
  expect(args).toContain('type=bind,src=' + root + ',dst=/opt/dsh,bind-recursive=disabled,readonly');
  expect(args).toContain('--network=none');
  expect(() => buildLinuxContainerArgs(spec, { dshHostDir: '../relative' })).toThrow('UNSAFE_MOUNT');
  const entry = linuxContainerEntry([], config);
  for (const value of ['127.0.0.1', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', '/opt/dsh/node_modules/.bin']) {
    expect(entry).toContain(value);
  }
  expect(linuxContainerEntry([], { dshHostDir: root })).not.toContain('HTTP_PROXY');
});

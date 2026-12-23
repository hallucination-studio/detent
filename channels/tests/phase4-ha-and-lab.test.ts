import { proposal, receipt, scratch } from './fixtures.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { createArtifactProxyHandler, startArtifactProxy } from '../../executor/lab/artifact-proxy.ts';
import { hubGovernanceSchema } from '../../executor/contracts.ts';
import type { RelayStore } from '../../executor/relay/store.ts';
import { startScheduler } from '../scheduler.ts';
import { loadWebhookSources } from '../webhooks/generic.ts';
import type { MysqlWebhookInbox, ReconcileQueue, ScheduleFireStore } from '../../executor/relay/control-plane.ts';
import { buildLinuxContainerArgs, linuxContainerEntry } from '../../runtime/src/index.ts';
import { createChannelEngine, settleProposalAndContinue, type ChannelEngineOptions } from '../engine.ts';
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

it('delivers bounded sanitized callback data and immediately checks live watches', async () => {
  const governance = hubGovernanceSchema.parse({ wakeups: [{ kind: 'webhook', source: 'build', id: 'callback' }] });
  const webhookSources = loadWebhookSources({ SOURCE_TOKEN: 'secret-value', DETENT_WEBHOOK_SOURCES: JSON.stringify([
    { source: 'build', auth: { kind: 'bearer', tokenEnv: 'SOURCE_TOKEN' }, targetIdPath: '/id', statusPath: '/state' },
  ]) });
  const payloads = [
    { id: 7, state: 'failed', errors: [{ reason: 'job secret-value', Authorization: 'private', access_token: 'hidden',
      'x-api-key': 'private', password: 'private', cookie: 'private', 'secret-value': 'ok' }] },
    { id: 8, state: 'failed', text: '大'.repeat(3000) },
  ];
  const createdAt = new Date().toISOString();
  const items = payloads.map((payload, i) => ({ eventKey: String(i), createdAt, payload: {
    kind: 'generic', source: 'build', envelope: { source: 'build', payload, eventKey: String(i) },
  } }));
  const inbox = { markDone: vi.fn(), markFailed: vi.fn(), claimNext: async () => items.shift() };
  const enqueueWakeup = vi.fn().mockResolvedValue({ inserted: true });
  const checkLiveWatch = vi.fn().mockResolvedValue({ terminal: true, summary: 'completed' });
  const relay = { ensureCase: async () => ({ caseId: 'c' }), enqueueWakeup, claimNextWakeup: vi.fn(),
    getCase: async () => ({ originChannel: 'im', permissionDomain: 'ops' }),
    listDueOrOverdueWatches: vi.fn().mockResolvedValueOnce([
      { caseId: 'c', watch: { watchId: 'w', kind: 'http_poll', createdAt }, timedOut: false },
    ]).mockResolvedValue([]), satisfyWatch: vi.fn().mockResolvedValue({ inserted: true }) };
  const worker = engine({ relay: relay as unknown as RelayStore, inbox: inbox as unknown as MysqlWebhookInbox,
    webhookSources, currentGovernance: () => governance, checkLiveWatch, maxConcurrentInbox: 1 });
  expect(await worker.drainInbox()).toBe(2);
  expect(inbox.markFailed).not.toHaveBeenCalled();
  expect(inbox.markDone).toHaveBeenCalledBefore(checkLiveWatch);
  expect(relay.listDueOrOverdueWatches).toHaveBeenCalledWith(undefined, 64,
    expect.objectContaining({ permissionDomain: 'ops', includeKind: 'http_poll' }));
  expect(relay.satisfyWatch).toHaveBeenCalledWith('c', 'w', expect.objectContaining({ kind: 'WATCH_MATCH' }));
  expect(relay.claimNextWakeup).toHaveBeenCalled();
  const data = enqueueWakeup.mock.calls.map(([item]) => item.payload.data);
  expect(data[0]).toMatchObject({ targetId: '7', status: 'failed', receivedAt: createdAt,
    body: { errors: [{ reason: 'job [redacted]', access_token: '[redacted]', Authorization: '[redacted]' }] } });
  expect(JSON.stringify(data)).not.toMatch(/private|hidden|secret-value/);
  expect(data[1]).toEqual({ targetId: '8', status: 'failed', receivedAt: createdAt, bodyTruncated: true });
});

it('claims each silent slot once across adapters and filters targeted schedules before claiming', async () => {
  const governance = hubGovernanceSchema.parse({ wakeups: [
    { id: 'silent' }, { id: 'chat', notifyTarget: { imThreadId: 't' } }, { id: 'issue', notifyTarget: { issueIid: 1 } },
  ].map(rule => ({ ...rule, kind: 'schedule', cron: '* * * * *', prompt: 'check' })) });
  const claims = new Set<string>(), sent: string[] = [];
  const fireStore = { getCursor: vi.fn(async () => undefined), setCursor: vi.fn(async () => undefined), markDispatched: vi.fn(),
    async claimFire(input: Parameters<ScheduleFireStore['claimFire']>[0]) {
      const fireKey = [input.channel, input.permissionDomain, input.projectId, input.scheduleId, input.scheduledFor].join('/');
      const claimed = !claims.has(fireKey);
      claims.add(fireKey);
      return { claimed, fireKey };
    } } as unknown as ScheduleFireStore;
  const schedulers = ['gitlab', 'im'].map(channel => startScheduler({
    channel, fireStore, permissionDomain: 'ops', currentGovernance: () => governance,
    now: () => new Date('2026-06-01T00:00:01Z'),
    acceptSchedule: s => !s.notifyTarget || ('imThreadId' in s.notifyTarget) === (channel === 'im'),
    onTrigger: ({ schedule }) => { sent.push(channel + '/' + schedule.id); },
  }));
  cleanup.push(() => Promise.all(schedulers.map(s => s.close())));
  await Promise.all(schedulers.map(s => s.tick()));
  expect(sent).toHaveLength(3);
  expect(sent).toEqual(expect.arrayContaining(['gitlab/issue', 'im/chat', expect.stringMatching(/\/silent$/)]));
  expect([...claims].every(key => key.startsWith('schedule/ops/'))).toBe(true);
  const claimNextWakeup = vi.fn();
  const worker = engine({ relay: { claimNextWakeup } as unknown as RelayStore, currentGovernance: () => governance,
    wakeupChannels: ['im', 'schedule'], acceptSchedule: s => !!s.notifyTarget?.imThreadId });
  await worker.drainWakeups();
  expect(claimNextWakeup.mock.calls[0][3].schedules).toEqual([{ projectId: 'hub', id: 'chat' }]);
});

it('allows a full lookup window after late approval without shortening a later expiry', async () => {
  const relay = { ensureCase: async () => ({ caseId: 'c' }), enqueueWakeup: vi.fn() } as unknown as RelayStore;
  const enqueue = vi.fn();
  const reconcileQueue = { enqueue } as unknown as ReconcileQueue;
  const now = Date.now();
  const p = proposal({ expiresAt: new Date(now + 100).toISOString() });
  await settleProposalAndContinue(p, receipt(p, 'unknown'), { relay, reconcileQueue });
  expect(Date.parse(enqueue.mock.calls[0][0].expiresAt)).toBeGreaterThanOrEqual(now + 6 * 3600_000);
  const later = proposal({ expiresAt: new Date(now + 60_000).toISOString() });
  await settleProposalAndContinue(later, receipt(later, 'partial'), { relay, reconcileQueue, reconcileTtlMs: 1000 });
  expect(enqueue.mock.calls[1][0].expiresAt).toBe(later.expiresAt);
});

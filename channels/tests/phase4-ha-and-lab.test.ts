import '../../executor/tests/offline.ts';
import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { collectWorkspaceProposal } from '../../colleague/engineering/proposal.ts';
import type { Executor } from '../../executor/execution.ts';
import type { HubProjectSpec } from '../../executor/hub.ts';
import { createArtifactProxyHandler, startArtifactProxy } from '../../executor/lab/artifact-proxy.ts';
import type { DeliveryOutbox, MysqlWebhookInbox, ReconcileQueue } from '../../executor/relay/control-plane.ts';
import type { RelayStore } from '../../executor/relay/store.ts';
import { createExecutorClient, createExecutorServer, type ExecutorService } from '../../executor/service.ts';
import { buildLinuxContainerArgs, linuxContainerEntry } from '../../runtime/src/index.ts';
import { createChannelEngine, type ChannelEngineOptions } from '../engine.ts';
import { imShortCode, imWorkspaceAllowed, inboundImSchema } from '../im/webhook.ts';
import { startScheduler } from '../scheduler.ts';
import { dispatchGenericWebhook, ingestGenericWebhook, loadWebhookSources } from '../webhooks/generic.ts';

const cleanup: (() => unknown)[] = [];
afterEach(async () => { while (cleanup.length) await cleanup.pop()!(); });

function scratch() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'p4-')));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function engine(options: Partial<ChannelEngineOptions>) {
  const instance = createChannelEngine({
    channel: 'im', permissionDomain: 'ops', handleInboxItem: vi.fn(), deliverOutboxItem: vi.fn(),
    handleWakeup: vi.fn(), ...options,
  });
  cleanup.push(instance.close);
  return instance;
}

it('claims an overdue job, looks up its effect and refreshes the card before expiration', async () => {
  const calls: string[] = [];
  const change = { id: 'D-1234ABCD', effectId: 'fx', owner: { channel: 'im', permissionDomain: 'ops' } };
  const job = { changeId: change.id, jobId: 'j', attempts: 1, expiresAt: new Date(0).toISOString() };
  const queue = {
    claimNext: vi.fn().mockResolvedValueOnce(job),
    settle: vi.fn(async () => { calls.push('settle'); }),
    expireOverdue: vi.fn(async () => { calls.push('sweep'); return 0; }),
  };
  const executor = {
    change: () => change,
    status: vi.fn().mockReturnValueOnce({ execution: 'unknown' }).mockReturnValue({ execution: 'confirmed', delivery: 'done' }),
    lookupOnly: vi.fn(async () => { calls.push('lookup'); }), reconcile: vi.fn(),
  };
  const worker = engine({
    reconcileQueue: queue as unknown as ReconcileQueue, executor: executor as unknown as ExecutorService,
    onReconcileUpdate: async () => { calls.push('update'); }, onCardSettled: () => { calls.push('notify'); },
  });
  expect(await worker.drainReconciles()).toBe(1);
  expect(calls).toEqual(['lookup', 'update', 'notify', 'settle', 'sweep']);
  expect(executor.lookupOnly).toHaveBeenCalledExactlyOnceWith('fx');
  expect(executor.reconcile).not.toHaveBeenCalled();
  expect(queue.settle).toHaveBeenCalledExactlyOnceWith('j', expect.any(String), 'confirmed', 'EXPIRED');
});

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

it('drains only opted-in continuation channels in the configured domain', async () => {
  const channels = ['im', 'schedule', 'webhook'];
  const items = channels.slice(1).map(channel => ({ channel, outboxId: channel,
    payload: { owner: { channel, permissionDomain: 'ops' }, body: channel, key: channel } }));
  const outbox = { claimNext: vi.fn(async () => items.shift()), markSent: vi.fn() };
  const respondContinuation = vi.fn();
  const worker = engine({ continuationChannels: channels, outbox: outbox as unknown as DeliveryOutbox, respondContinuation });
  expect(await worker.drainContinuations()).toBe(2);
  expect(respondContinuation.mock.calls.map(call => call[1])).toEqual(['schedule', 'webhook']);
  expect(outbox.claimNext).toHaveBeenCalledWith(expect.any(String), expect.any(Number), undefined,
    { channels, permissionDomain: 'ops', onlyKinds: ['continuation'] });
});

it('polls only due or timed-out watches and reads each Case once', async () => {
  const future = new Date(Date.now() + 60_000).toISOString(), past = new Date(0).toISOString();
  const rows = ['early', 'ready', 'timeout'].map(watchId => ({
    caseId: 'c', nextPollAt: watchId === 'ready' ? past : future, timedOut: watchId === 'timeout',
    watch: { watchId, timeoutAt: watchId === 'timeout' ? past : future, createdAt: past, kind: 'adapter' },
  }));
  const relay = {
    listDueOrOverdueWatches: async () => rows, watchingCases: vi.fn(),
    getCase: vi.fn(async () => ({ caseId: 'c', permissionDomain: 'ops', originChannel: 'im' })),
    satisfyWatch: vi.fn(), claimNextWakeup: vi.fn(),
  };
  const checkLiveWatch = vi.fn(async () => ({ terminal: false, summary: 'pending' }));
  expect(await engine({ relay: relay as unknown as RelayStore, checkLiveWatch }).pollWatches()).toBe(1);
  expect(relay.watchingCases).not.toHaveBeenCalled();
  expect(relay.getCase).toHaveBeenCalledOnce();
  expect(checkLiveWatch.mock.calls).toEqual([[rows[1].watch], [rows[2].watch]]);
  expect(relay.satisfyWatch).toHaveBeenCalledWith('c', 'timeout', expect.any(Object));
});

it('isolates cron budgets by slot and keeps the same dedup key for repeated delivery', async () => {
  const records: { caseId: string; dedupKey: string }[] = [];
  const relay = {
    ensureCase: async ({ originTopic }: { originTopic: string }) => ({ caseId: originTopic }),
    enqueueWakeup: async (event: typeof records[number]) => { records.push(event); },
  };
  for (let i = 0; i < 2; i++) {
    const scheduler = startScheduler({
      currentProjects: () => [{ id: 'p', schedules: [{ id: 'hourly', cron: '0 * * * *', enabled: true,
        timezone: 'UTC', audience: 'internal', prompt: 'check' }] } as HubProjectSpec],
      relay: relay as unknown as RelayStore, permissionDomain: 'ops',
      now: () => new Date('2026-12-01T02:00:00Z'), tickMs: 7200_000,
    });
    cleanup.push(scheduler.close);
    expect(await scheduler.tick()).toBe(2);
  }
  expect(records[0].caseId).not.toBe(records[1].caseId);
  expect(records.slice(0, 2)).toEqual(records.slice(2));
  for (const record of records) expect(record.caseId).toBe('schedule/hourly/' + record.dedupKey.slice(9, 25));
});

it('checks fresh signed raw bytes, supports rotating v1 keys and preserves nonterminal watches', async () => {
  const secret = randomUUID();
  const sources = loadWebhookSources({ TEST_SECRET: secret, DETENT_WEBHOOK_SOURCES: JSON.stringify([{
    source: 'build', statusPath: '/state', terminalStatuses: ['done', 'skip'], ignoreStatuses: ['skip'],
    auth: { kind: 'hmac-sha256', secretEnv: 'TEST_SECRET', signatureFormat: 'timestamp-v1' },
  }]) });
  const relay = { satisfyWatch: vi.fn(), findCasesByWatch: vi.fn(async () => [{
    caseId: 'c', permissionDomain: 'ops', watches: [{ kind: 'adapter', binding: 'build', watchId: 'w' }],
  }]) };
  const deps = { permissionDomain: 'ops', relay: relay as unknown as RelayStore };
  const now = Math.floor(Date.now() / 1000);
  const submit = (t: number, tamper = false) => {
    const body = Buffer.from('{ "state": "done" }');
    const sig = createHmac('sha256', secret).update(t + '.').update(body).digest('hex');
    return ingestGenericWebhook('build', tamper ? Buffer.from('{"state":"done"}') : body,
      { 'x-webhook-signature': 't=' + t + ',v1=' + '0'.repeat(64) + ',v1=' + sig }, sources, deps);
  };
  for (const state of ['running', 'skip', undefined]) {
    expect(await dispatchGenericWebhook(sources.get('build')!, {
      source: 'build', eventKey: 'e', receivedAt: new Date().toISOString(), payload: { state },
    }, deps)).toBe(0);
  }
  expect((await submit(now - 301)).status).toBe(403);
  expect((await submit(now + 600)).status).toBe(403);
  expect((await submit(now, true)).status).toBe(403);
  expect(relay.findCasesByWatch).not.toHaveBeenCalled();
  expect((await submit(now)).status).toBe(204);
  expect(relay.satisfyWatch).toHaveBeenCalledOnce();
});

it('binds IM decisions to the signed message subject and applies all audience ceilings', () => {
  const message = inboundImSchema.parse({ workspaceId: 'svc', threadId: 't', messageId: 'm', senderId: 'alice',
    timestamp: new Date().toISOString(), text: '同意 D-1234ABCD' });
  expect(() => imShortCode(message)).toThrow('UNVERIFIED_DECISION');
  const signed = { ...message, approvalSignature: 'sha256=' + 'a'.repeat(64) };
  for (const [verb, decision] of [['同意', 'approve'], ['拒绝', 'reject'], ['查证', 'inspect']]) {
    expect(imShortCode({ ...signed, text: verb + ' D-1234ABCD' })).toMatchObject({
      decision, changeId: 'D-1234ABCD', approverId: 'alice', interactionId: 'm', workspaceId: 'svc',
    });
  }
  expect(imShortCode({ ...signed, text: '> 同意 D-1234ABCD' })).toBeUndefined();
  const hub = {
    hubProjects: [{ id: 'svc', repositories: {}, metadata: { audiencePolicyId: 'team' },
      owners: { project: ['alice'] }, resources: {}, environments: {}, httpSources: [] }],
    hubAudiences: [{ id: 'team', level: 'confidential' as const, maxClassification: 'internal' as const, allowedProjects: ['svc'] }],
  };
  expect(imWorkspaceAllowed(hub, 'svc', 'internal')).toBe(true);
  expect(imWorkspaceAllowed(hub, 'other', 'internal')).toBe(false);
  expect(imWorkspaceAllowed(hub, 'svc', 'confidential')).toBe(false);
  expect(imWorkspaceAllowed(hub, 'svc', 'internal', undefined, 'unknown')).toBe(false);
});

it('restricts artifact methods, origins, headers, redirects, bytes and time', async () => {
  await expect(startArtifactProxy({ socketPath: 'relative', allowedOrigins: [] })).rejects.toThrow('INVALID_PROXY_CONFIG');
  const send = vi.fn<typeof fetch>(async (_url, init) => new Response(init?.method === 'HEAD' ? null : 'ok'));
  const handle = createArtifactProxyHandler({ allowedOrigins: ['http://mirror.test'], maxBytes: 3, timeoutMs: 200, fetch: send });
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

it('collects base..HEAD plus later edits and still rejects committed symlinks and secrets', () => {
  const cwd = scratch();
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } }).trim();
  git('init', '-q');
  const commit = () => { git('add', '-A'); git('commit', '-qm', 'test'); };
  writeFileSync(join(cwd, 'old'), 'removed');
  commit();
  const base = git('rev-parse', 'HEAD');
  unlinkSync(join(cwd, 'old'));
  writeFileSync(join(cwd, 'new file'), 'committed');
  commit();
  expect(git('status', '--porcelain')).toBe('');
  const collect = () => collectWorkspaceProposal({ operation: 'propose', fromWorkspace: true, base }, { cwd, allowedRoots: [cwd] });
  expect(collect()).toEqual({ base, files: { 'new file': 'committed' }, deleteFiles: ['old'] });
  writeFileSync(join(cwd, 'new file'), 'edited');
  expect(collect().files).toEqual({ 'new file': 'edited' });
  symlinkSync('/outside', join(cwd, 'link'));
  commit();
  expect(collect).toThrow('SYMLINK_FORBIDDEN');
  unlinkSync(join(cwd, 'link'));
  writeFileSync(join(cwd, 'new file'), '-----BEGIN PRIVATE KEY-----');
  commit();
  expect(collect).toThrow('SECRET_MATERIAL_FORBIDDEN');
});

it('projects only safe hub fields and forwards exact allowlisted RPC error codes', async () => {
  const token = randomUUID();
  const host = { changeAsync: vi.fn().mockRejectedValueOnce(Error('STALE')).mockRejectedValueOnce(Error('STALE:' + token)) };
  const summary = { revision: 'rev', projectIds: ['p'], rootOwners: ['im:user'] };
  const server = await createExecutorServer(host as unknown as Executor, token, 0, '127.0.0.1',
    { hubInfo: () => ({ ...summary, extraSecrets: [token] }) });
  cleanup.push(server.close);
  const client = createExecutorClient(server.url, token);
  expect(await client.hubInfo!()).toEqual(summary);
  await expect(client.change('D-1234ABCD')).rejects.toThrow(/^STALE$/);
  await expect(client.change('D-1234ABCD')).rejects.toThrow(/^EXECUTOR_REFUSED$/);
});

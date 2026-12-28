import { Agent, createServer } from 'node:http';
import type { Socket } from 'node:net';
import { duplexPair } from 'node:stream';
import type { GatewayService } from '../../executor/contracts.ts';
import * as sockets from '../../executor/gateway/socket-server.ts';
vi.mock('../../executor/lab/workspace.ts', () => ({ openLab: vi.fn() }));
import { expect, it, vi } from 'vitest';
import * as executor from '../../executor/lab/workspace.ts';
import { Colleague, type Partition } from '../colleague.ts';

it('skips a busy oldest room, evicts the next idle one and never allocates a seventeenth busy Lab', async () => {
  const rooms: number[] = [];
  const pending = Promise.withResolvers<void>();
  const open = vi.spyOn(executor, 'openLab').mockImplementation(async (_, identity) => ({
    expiresAt: Date.now() + 60000,
    async run(input: string) {
      if (input === 'hold') await pending.promise;
      return { finishReason: 'completed', finalResponse: 'answer' };
    },
    clean: (s: string) => s,
    async close() { rooms.push(Number(identity.speakerId)); },
  } as Awaited<ReturnType<typeof executor.openLab>>));
  const brain = new Colleague({ apiKey: 'unused' }, undefined, undefined, undefined, { labWaitTimeoutMs: 10 });
  const ask = (i: number, input = 'hello') => {
    const owner: Partition = { channel: 'cli', permissionDomain: 'd', projectId: 'p', speakerId: String(i),
      audience: 'internal', internal: false, topic: 'local', threadScope: 'terminal' };
    return brain.ask(owner, input, async () => true);
  };
  try {
    for (let i = 0; i < 16; i++) await ask(i);
    const first = ask(0, 'hold');
    await ask(16);
    expect(rooms).toEqual([1]);
    const rest = Array.from({ length: 15 }, (_, i) => ask(i + 2, 'hold'));
    await expect(ask(17)).rejects.toThrow('LAB_LIMIT');
    expect(open).toHaveBeenCalledTimes(17);
    pending.resolve();
    await Promise.all([first, ...rest]);
  } finally {
    pending.resolve();
    await brain.close();
  }
});

const owner: Partition = { channel: 'gitlab', permissionDomain: 'ops', projectId: 'svc', speakerId: 'alice',
  audience: 'internal', internal: false, topic: 'mr/1', threadScope: 'timeline' };

function mockRooms(run: (input: string, signal?: AbortSignal, commitments?: unknown) => Promise<void>) {
  const close = vi.fn(async () => undefined);
  const open = vi.spyOn(executor, 'openLab').mockImplementation(async () => ({
    expiresAt: Date.now() + 60_000,
    async run(input: string, _commitments: unknown, _deliveryId: unknown, _lease: unknown, signal?: AbortSignal) {
      await run(input, signal, _commitments);
      return { finishReason: 'completed', finalResponse: 'answer' };
    },
    clean: (s: string) => s, close,
  } as unknown as Awaited<ReturnType<typeof executor.openLab>>));
  return { open, close };
}

it('backs off on a busy writer then verifies and releases only the acquired epoch', async () => {
  const { open } = mockRooms(async () => {});
  const acquire = vi.fn().mockRejectedValueOnce(Error('SESSION_WRITER_BUSY')).mockRejectedValueOnce(Error('SESSION_WRITER_BUSY'))
    .mockResolvedValue({ sessionWriterEpoch: 5 });
  const verify = vi.fn(async () => true), release = vi.fn(async () => {});
  const brain = new Colleague({ apiKey: 'unused' }, undefined, undefined, undefined, {
    writerBusyRetryMs: 5, writerBusyMaxWaitMs: 1000, writerOwner: 'owner',
    sessionLeases: { acquire, verify, release } as unknown as import('../../executor/relay/control-plane.ts').SessionWriterLeaseStore,
  });
  try {
    const start = Date.now();
    expect(await brain.ask(owner, 'inspect', async () => true)).toBe('answer');
    expect(Date.now() - start).toBeGreaterThanOrEqual(10);
    expect(acquire).toHaveBeenCalledTimes(3);
    expect(open).toHaveBeenCalledOnce();
    expect(verify).toHaveBeenCalledWith(expect.any(String), 'owner', 5);
    expect(release).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'owner', 5);
  } finally { await brain.close(); }
});

it('waits for Lab capacity, cancels a waiter and drops an aborted active room', async () => {
  const ready = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const active = new AbortController(), queued = new AbortController();
  const { open, close } = mockRooms(async (input, signal) => {
    if (input !== 'hold') return;
    expect(signal).toBe(active.signal);
    ready.resolve();
    await release.promise;
  });
  const brain = new Colleague({ apiKey: 'unused' }, undefined, undefined, undefined,
    { maxConcurrentLabs: 1, labWaitTimeoutMs: 2000 });
  const ask = (speakerId: string, input: string, signal?: AbortSignal) =>
    brain.ask({ ...owner, speakerId }, input, async () => true, undefined, undefined, { signal });
  try {
    const first = ask('alice', 'hold', active.signal);
    await ready.promise;
    const next = ask('bob', 'review');
    const cancelled = ask('carol', 'review', queued.signal);
    await new Promise(resolve => setTimeout(resolve, 20));
    queued.abort(Error('MR_TERMINAL'));
    await expect(cancelled).rejects.toThrow('MR_TERMINAL');
    expect(open).toHaveBeenCalledOnce();
    active.abort(Error('MR_SUPERSEDED'));
    release.resolve();
    await expect(first).rejects.toThrow('MR_SUPERSEDED');
    await expect(next).resolves.toBe('answer');
    expect(open).toHaveBeenCalledTimes(2);
    expect(close).toHaveBeenCalledOnce();
  } finally { release.resolve(); await brain.close(); }
});

// Keep the real listener whenever available. Under Seatbelt exercise the same HTTP parser,
// session tokens and gateway handler over a paired stream, including revocation on close.
function roomTransport() {
  const start = sockets.startGatewaySocketServer;
  const agents = new Map<string, Agent>();
  vi.spyOn(sockets, 'startGatewaySocketServer').mockImplementation(async options => {
    try { return await start(options); }
    catch (error) {
      const e = error as NodeJS.ErrnoException;
      if (e.code !== 'EPERM' || e.syscall !== 'listen') throw error;
    }
    const { gateway, signingKey, socketPath, watch } = options;
    const handler = sockets.createGatewaySocketHandler(gateway, signingKey, watch, options.proposalControl, options.sharedThread);
    const server = createServer((req, res) => {
      handler.handle(req, res).catch(() => res.destroy());
    });
    const agent = new Agent();
    agent.createConnection = () => {
      const [client, peer] = duplexPair();
      server.emit('connection', peer);
      return client as Socket;
    };
    agents.set(socketPath, agent);
    return { socketPath, issueSessionToken: handler.issueSessionToken, revokeSessionToken: handler.revokeSessionToken,
      async close() {
        handler.clear();
        agents.delete(socketPath);
        agent.destroy();
        server.closeAllConnections();
      } };
  });
  return (socketPath: string) => agents.get(socketPath);
}

it('withdraws only pending proposals from the current turn and keeps canceled IDs out of approvals', async () => {
  const transport = roomTransport();
  const { request } = await import('node:http');
  const { proposal, receipt } = await import('./fixtures.ts');
  const p = proposal({ id: 'D-1234ABCD', owner, environment: 'prod' });
  const next = proposal({ owner, environment: 'prod' });
  let state = 'pending';
  const gateway = {
    listServices: () => [],
    dispatch: () => ({ outcome: 'gated', tier: 'GATED', proposal: state === 'next' ? next : p }),
    proposal(id: string) {
      if (id === next.id) return next;
      if (id !== p.id) throw Error('MISSING');
      if (state === 'foreign') return { ...p, sessionId: 'other' };
      if (state === 'hidden') return { ...p, level: 'restricted' };
      if (state === 'other') return { ...p, owner: { ...owner, speakerId: 'other' } };
      return p;
    },
    receipt: () => state === 'settled' ? receipt(p) : undefined,
    bound: () => state === 'bound', voted: () => state === 'voted', votes: () => state === 'partial' ? [{}] : [],
  };
  const { open } = mockRooms(async (input, _signal, commitments) => {
    const { gatewaySocket: socketPath, gatewayToken } = open.mock.calls[0][0];
    function call(path: string, method = 'GET') {
      return new Promise<{ code: number; body: unknown }>((resolve, reject) => {
        const req = request({ socketPath, agent: transport(socketPath!), path: '/v1/' + path, method,
          headers: { authorization: 'Bearer ' + gatewayToken, 'content-type': 'application/json' } }, res => {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', chunk => { raw += chunk; });
          res.on('end', () => resolve({ code: res.statusCode!, body: JSON.parse(raw) }));
        });
        req.on('error', reject);
        req.end(path === 'dispatch' ? JSON.stringify({ request: p.frozenRequest }) : undefined);
      });
    }
    const status = () => call('receipt/' + p.id);
    const cancel = (id = p.id) => call('cancel/' + id, 'POST');
    const refused = { code: 409, body: { error: 'NOT_PENDING_IN_TURN' } };
    if (input === 'resume') {
      expect(commitments).toEqual([next.id + '(project=app,environment=prod) waiting']);
      expect(await call('receipts')).toEqual({ code: 200, body: [{ proposalId: next.id, project: 'app',
        environment: 'prod', resourceScope: next.resourceScope, status: 'waiting' }] });
      expect(await cancel(next.id)).toEqual(refused);
      expect(await status()).toMatchObject({ body: { status: 'canceled' } });
      return;
    }
    expect(await cancel()).toEqual(refused);
    expect(await call('dispatch', 'POST')).toMatchObject({ code: 200 });
    const scope = { proposalId: p.id, project: 'app', environment: 'prod', resourceScope: p.resourceScope };
    expect(await status()).toEqual({ code: 200, body: { ...scope, status: 'waiting' } });
    expect(await call('receipts')).toEqual({ code: 200, body: [{ ...scope, status: 'waiting' }] });
    const missing = { code: 404, body: { error: 'NOT_FOUND' } };
    expect(await call('receipt/D-FFFFFFFF')).toEqual(missing);
    expect(await cancel('D-FFFFFFFF')).toEqual(missing);
    for (state of ['foreign', 'hidden', 'other']) {
      expect(await status()).toEqual(missing);
      expect(await call('receipts')).toEqual({ code: 200, body: [] });
      expect(await cancel()).toEqual(missing);
    }
    for (state of ['bound', 'voted', 'partial', 'settled'])
      expect(await cancel()).toEqual({ code: 409, body: { error: 'ALREADY_BOUND_OR_SETTLED' } });
    expect(await status()).toMatchObject({ body: { status: 'confirmed' } });
    expect(await call('receipts')).toMatchObject({ code: 200, body: [{ ...scope, status: 'confirmed',
      receipt: { proposalId: p.id, status: 'confirmed' } }] });
    state = 'pending';
    expect(await cancel()).toEqual({ code: 200, body: { proposalId: p.id, status: 'canceled', canceled: true } });
    expect(await status()).toEqual({ code: 200, body: { ...scope, status: 'canceled' } });
    expect(await cancel()).toEqual(refused);
    state = 'next';
    expect(await call('dispatch', 'POST')).toMatchObject({ code: 200 });
  });
  const brain = new Colleague({ apiKey: 'unused' }, gateway as unknown as GatewayService);
  const onProposal = vi.fn();
  try {
    await brain.ask(owner, 'start', async () => true, onProposal);
    expect(onProposal).toHaveBeenCalledExactlyOnceWith(next.id, expect.objectContaining({ proposal: next }));
    await brain.ask(owner, 'resume', async () => true);
  } finally { await brain.close(); }
});

it('carries visible proposals across speakers in one shared session and excludes other threads', async () => {
  const { proposal, receipt } = await import('./fixtures.ts');
  const p = proposal({ owner, environment: 'prod' });
  const r = receipt(p);
  const gateway = { listServices: () => [], proposal: () => p, receipt: () => r,
    dispatch: () => ({ tier: 'GATED', outcome: 'gated', proposal: p }) } as unknown as GatewayService;
  const start = vi.spyOn(sockets, 'startGatewaySocketServer').mockImplementation(async options => ({
    socketPath: options.socketPath, issueSessionToken: () => 'token', revokeSessionToken: vi.fn(), close: vi.fn(),
  }));
  mockRooms(async (input, _signal, commitments) => {
    const options = start.mock.calls.at(-1)![0];
    expect(options.sharedThread).toBe(true);
    if (input === 'submit') {
      await options.gateway.dispatch(owner, 'ignored', p.frozenRequest);
      return;
    }
    const shared = input === 'peer';
    expect(commitments).toEqual(shared ? [p.id + '(project=app,environment=prod) confirmed'] : []);
    expect(await options.proposalControl!.list!(owner, 'ignored')).toEqual(shared ? [{ proposalId: p.id,
      project: p.project, environment: p.environment, resourceScope: p.resourceScope, status: 'confirmed', receipt: r }] : []);
  });
  const brain = new Colleague({ apiKey: 'unused' }, gateway, undefined, undefined, { sharedThreadSessions: true });
  try {
    await brain.ask(owner, 'submit', async () => true);
    await brain.ask({ ...owner, speakerId: 'bob' }, 'peer', async () => true);
    await brain.ask({ ...owner, threadScope: 'other' }, 'other', async () => true);
  } finally { await brain.close(); }
});

it('pins gateway dispatch to the active room and returns gated proposals with their receipt', async () => {
  const transport = roomTransport();
  const { request: httpRequest } = await import('node:http');
  const { proposal, receipt } = await import('./fixtures.ts');
  const p = proposal({ owner });
  const gated = { outcome: 'gated', tier: 'GATED', proposal: p, receipt: receipt(p) };
  const dispatch = vi.fn(async () => gated);
  const listServices = vi.fn(async () => []);
  async function postDispatch(socketPath: string, token: string) {
    return new Promise<{ status: number; body: unknown }>((resolve, reject) => {
      const req = httpRequest({ socketPath, agent: transport(socketPath), path: '/v1/dispatch', method: 'POST',
        headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } }, res => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) }));
      });
      req.on('error', reject);
      req.end(JSON.stringify({ request: p.frozenRequest }));
    });
  }
  const { open } = mockRooms(async () => {
    const config = open.mock.calls[0][0] as executor.LabConfig;
    const res = await postDispatch(config.gatewaySocket!, config.gatewayToken!);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(gated);
  });
  const onDispatchReceipt = vi.fn(async () => undefined);
  const brain = new Colleague({ apiKey: 'unused' }, { dispatch, listServices } as unknown as GatewayService, undefined, undefined,
    { onDispatchReceipt });
  const onProposal = vi.fn();
  try {
    await brain.ask(owner, 'test', async () => true, onProposal);
    expect(listServices).toHaveBeenCalledWith(owner);
    expect(dispatch).toHaveBeenCalledWith(owner, open.mock.calls[0][0].sessionId, p.frozenRequest, undefined);
    expect(onDispatchReceipt).toHaveBeenCalledExactlyOnceWith(p, gated.receipt, undefined);
    expect(onDispatchReceipt).toHaveBeenCalledBefore(onProposal);
    expect(onProposal).toHaveBeenCalledWith(p.id, gated);
  } finally { await brain.close(); }
  const config = open.mock.calls[0][0] as executor.LabConfig;
  await expect(postDispatch(config.gatewaySocket!, config.gatewayToken!)).rejects.toThrow();
});

it('persists a GATED receipt even if the Lab fails to finish its turn', async () => {
  const transport = roomTransport();
  const { request: httpRequest } = await import('node:http');
  const { proposal, receipt } = await import('./fixtures.ts');
  const p = proposal({ owner }), r = receipt(p, 'unknown');
  const gateway = {
    listServices: async () => [],
    dispatch: () => ({ outcome: 'gated', tier: 'GATED', proposal: p, receipt: r }),
  } as unknown as GatewayService;
  const { open } = mockRooms(async () => {
    const config = open.mock.calls[0][0] as executor.LabConfig;
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest({ socketPath: config.gatewaySocket!, agent: transport(config.gatewaySocket!), path: '/v1/dispatch', method: 'POST',
        headers: { authorization: 'Bearer ' + config.gatewayToken!, 'content-type': 'application/json' } }, res => {
        res.resume();
        res.on('end', () => resolve());
      });
      req.on('error', reject);
      req.end(JSON.stringify({ request: p.frozenRequest }));
    });
    throw Error('INTERRUPTED');
  });
  const onDispatchReceipt = vi.fn(async () => undefined);
  const brain = new Colleague({ apiKey: 'unused' }, gateway, undefined, undefined, { onDispatchReceipt });
  try {
    await expect(brain.ask(owner, 'test', async () => true, undefined, 17)).rejects.toThrow('INTERRUPTED');
    expect(onDispatchReceipt).toHaveBeenCalledExactlyOnceWith(p, r, 17);
  } finally { await brain.close(); }
});

it('drains an in-flight write dispatch before propagating an early Lab failure', async () => {
  const { proposal, receipt } = await import('./fixtures.ts');
  const p = proposal({ owner }), r = receipt(p);
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const gateway = {
    listServices: async () => [],
    async dispatch() {
      started.resolve();
      await finish.promise;
      return { outcome: 'gated' as const, tier: 'GATED' as const, proposal: p, receipt: r };
    },
  } as unknown as GatewayService;
  const start = vi.spyOn(sockets, 'startGatewaySocketServer').mockImplementation(async options => ({
    socketPath: options.socketPath, issueSessionToken: () => 'token', revokeSessionToken: vi.fn(), close: vi.fn(),
  }));
  mockRooms(async () => {
    void Promise.resolve(start.mock.calls.at(-1)![0].gateway.dispatch(owner, 'ignored', p.frozenRequest)).catch(() => undefined);
    await started.promise;
    setTimeout(() => finish.resolve(), 15);
    throw Error('LAB_CRASHED');
  });
  const onMutation = vi.fn(), onProposal = vi.fn();
  const brain = new Colleague({ apiKey: 'unused' }, gateway);
  try {
    await expect(brain.ask(owner, 'test', async () => true, onProposal, undefined, { onMutation })).rejects.toThrow('LAB_CRASHED');
    expect(onMutation).toHaveBeenCalledOnce();
    expect(onProposal).toHaveBeenCalledExactlyOnceWith(p.id, expect.objectContaining({ proposal: p, receipt: r }));
  } finally { finish.resolve(); await brain.close(); }
});

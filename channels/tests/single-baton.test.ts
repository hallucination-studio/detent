import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { gatewayActionRequestSchema, type GatewayService } from '../../executor/contracts.ts';
import * as sockets from '../../executor/gateway/socket-server.ts';
import { openLab, type LabConfig } from '../../executor/lab/workspace.ts';
import type { DeliveryOutbox, MysqlWebhookInbox } from '../../executor/relay/control-plane.ts';
import type { RelayStore } from '../../executor/relay/store.ts';
import { digest } from '../../executor/seal.ts';
import { assemble, verifyReply, type GitLabClient, type Note, type OutboundPart } from '../../gitlab/src/index.ts';
import { caseIdentity, Colleague } from '../colleague.ts';
import { webhook } from '../gitlab/index.ts';
import { handleUnattendedWakeup } from '../gitlab/main.ts';
import { owner, proposal, receipt, scratch, using } from './fixtures.ts';

vi.mock('../../executor/lab/workspace.ts', () => ({ openLab: vi.fn() }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const change = gatewayActionRequestSchema.parse({ carrier: 'http', serviceId: 'api', method: 'POST', path: '/jobs' });
const issue = { object_kind: 'issue', project: { id: 1 }, user: { id: 7 },
  object_attributes: { action: 'open', iid: 2, id: 45 } };
const signingKey = 's'.repeat(32);

function setup(options: { cancel?: boolean; autoApprove?: boolean; failAfterDispatch?: boolean; unattended?: boolean } = {}) {
  // Drive the real bearer and proposal handlers without opening a listening socket.
  const handlers = new Map<string, ReturnType<typeof sockets.createGatewaySocketHandler>>();
  vi.spyOn(sockets, 'startGatewaySocketServer').mockImplementation(async params => {
    const { gateway, socketPath, signingKey, watch, proposalControl } = params;
    const handler = sockets.createGatewaySocketHandler(gateway, signingKey, watch, proposalControl);
    handlers.set(socketPath, handler);
    return { ...handler, socketPath, async close() { handler.clear(); } };
  });
  async function call(config: LabConfig, path: string, data: unknown) {
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(data))]), {
      method: 'POST', url: '/v1/' + path, headers: { authorization: 'Bearer ' + config.gatewayToken },
    });
    let result: unknown;
    const res = { writeHead(status: number) {
      return { end(body: string) { result = { status, data: JSON.parse(body) }; } };
    } };
    await handlers.get(config.gatewaySocket!)!.handle(req as IncomingMessage, res as ServerResponse);
    return result;
  }

  const room = options.unattended ? { ...owner, channel: 'schedule', projectId: 'app', threadScope: 'daily',
    topic: 'schedule/daily/now', speakerId: 'system:scheduler' } : owner;
  const p = proposal({ owner: room, sessionId: 'original', frozenRequest: change, requestDigest: digest(change) });
  const r = receipt(p);
  const dispatch = vi.fn<GatewayService['dispatch']>(() => ({ outcome: 'gated', tier: 'GATED', proposal: p,
    ...(options.autoApprove && { autoApproved: true, receipt: r }) }));
  const gateway = { listServices: () => [], dispatch, proposal: () => p, receipt: () => options.autoApprove ? r : undefined,
    bound: () => false, voted: () => false, votes: () => [] } as unknown as GatewayService;
  const budget = { rejectedDigests: {} as Record<string, string> };
  const record = { ...caseIdentity(room), caseId: 'case', sessionId: p.sessionId, watches: [], budget };
  const clearRejectedDigests = vi.fn(async () => { budget.rejectedDigests = {}; });
  const enqueueWakeup = vi.fn(), claimNextWakeup = vi.fn(), settleWakeup = vi.fn(), releaseWakeupLease = vi.fn(async () => {});
  const relay = { ensureCase: async () => record, getCase: async () => record, findCaseByIdentity: async () => record,
    clearRejectedDigests, enqueueWakeup, claimNextWakeup, settleWakeup, releaseWakeupLease, markWakeupAdmitted: vi.fn() } as unknown as RelayStore;
  const calls: unknown[] = [], inputs: string[] = [];
  vi.mocked(openLab).mockClear().mockImplementation(async config => ({
    expiresAt: Date.now() + 60_000, clean: (s: string) => s, close: vi.fn(),
    async run(input: string) {
      inputs.push(input);
      if (!options.autoApprove || !dispatch.mock.calls.length) {
        calls.push(await call(config, 'dispatch', { request: change }));
        if (options.cancel) calls.push(await call(config, 'cancel/' + p.id, {}));
        if (options.failAfterDispatch) throw Error('GITLAB_TRANSIENT');
      }
      return { finishReason: 'completed', finalResponse: 'answer' };
    },
  } as unknown as Awaited<ReturnType<typeof openLab>>));
  const onProposal = vi.fn(), onDispatchReceipt = vi.fn();
  const brain = using(new Colleague({ apiKey: 'unused', memoryDir: scratch() }, gateway, relay, undefined,
    { maxConcurrentLabs: 1, onDispatchReceipt }));
  const ask = (readOnly = false) => brain.ask(room, 'request', async () => true, onProposal, 9, { readOnly });
  return { ask, brain, calls, inputs, onProposal, dispatch, onDispatchReceipt, p, r, relay, budget,
    clearRejectedDigests, enqueueWakeup, claimNextWakeup, settleWakeup, releaseWakeupLease };
}

function gitlab(brain: Colleague, relay?: RelayStore, options?: Pick<Parameters<typeof webhook>[0], 'onUnattendedWakeup' | 'outbox'>) {
  const notes: Note[] = [];
  const checkSpeakerAccess = vi.fn<GitLabClient['checkSpeakerAccess']>().mockResolvedValue(true);
  const resolveWriteAudience = vi.fn<GitLabClient['resolveWriteAudience']>()
    .mockResolvedValue({ verified: true, level: owner.audience, internal: false });
  const createNote = vi.fn(async (_project, _topic, parts: OutboundPart[]) => {
    const note = { id: notes.length + 1, author: { id: 88 }, internal: false, system: false, body: assemble(parts) };
    notes.push(note);
    return note;
  });
  const updateNote = vi.fn(async (_project, _topic, id: number, parts: OutboundPart[]) => {
    notes[id - 1].body = assemble(parts);
    return notes[id - 1];
  });
  const client = { baseUrl: 'https://test.example', listNotes: async () => notes, createNote, updateNote,
    getNote: async (_project: number, _topic: unknown, id: number) => notes[id - 1], checkSpeakerAccess, resolveWriteAudience,
    getIssue: async () => ({ iid: 2, author: { id: 7 }, title: 'Release alpha', description: 'Keep beta unchanged' }),
  } as unknown as GitLabClient;
  const row = { state: 'PENDING', eventKey: 'issue', payload: { kind: 'gitlab', event: issue } };
  let due = true;
  const claimNext = async () => {
    if (!due || row.state !== 'PENDING') return;
    due = false;
    row.state = 'CLAIMED';
    return row;
  };
  const markFailed = vi.fn(async () => { row.state = 'PENDING'; });
  const markDone = vi.fn(async (_key, _owner, conflict) => { row.state = conflict ? 'CONFLICT' : 'DELIVERED'; });
  const inbox = { claimNext, markDone, markFailed } as unknown as MysqlWebhookInbox;
  const handle = using(webhook({ brain, relay, client, inbox, ...options, projectId: 1, botId: 88, permissionDomain: 'ops',
    signingKey, cardKey: 'c'.repeat(32), secret: 'hook', receiptDir: scratch() }));
  const drain = () => {
    due = true;
    return handle.drainInbox();
  };
  return { handle, notes, createNote, updateNote, drain, row, markFailed, markDone, checkSpeakerAccess, resolveWriteAudience };
}

it('withdraws an unbound proposal in the same turn without publishing it', async () => {
  const f = setup({ cancel: true });
  expect(await f.ask()).toBe('answer');
  expect(f.calls).toMatchObject([{ status: 200, data: { outcome: 'gated' } },
    { status: 200, data: { status: 'canceled', proposalId: f.p.id, canceled: true } }]);
  expect(f.onProposal).not.toHaveBeenCalled();
  expect(openLab).toHaveBeenCalledOnce();
});

it('publishes a pending proposal after one Lab and keeps automatic MR review read-only', async () => {
  const f = setup();
  await f.ask(true);
  expect(f.calls[0]).toMatchObject({ data: { outcome: 'denied', reason: 'READ_ONLY_REVIEW' } });
  expect(f.dispatch).not.toHaveBeenCalled();
  await f.ask();
  expect(f.onProposal).toHaveBeenCalledExactlyOnceWith(f.p.id, { outcome: 'gated', tier: 'GATED', proposal: f.p });
  expect(openLab).toHaveBeenCalledOnce();
});

it('blocks the exact rejected digest even with an empty reason until a new human turn clears it', async () => {
  const f = setup({ autoApprove: true });
  f.budget.rejectedDigests[f.p.requestDigest] = '';
  await f.ask();
  expect(f.calls[0]).toMatchObject({ data: { outcome: 'denied', reason: 'PREVIOUSLY_REJECTED' } });
  expect(f.dispatch).not.toHaveBeenCalled();
  expect(f.onProposal).not.toHaveBeenCalled();
  const { handle } = gitlab(f.brain, f.relay);
  expect(await handle(issue)).toBe(204);
  expect(f.clearRejectedDigests).toHaveBeenCalledExactlyOnceWith('case');
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it('returns a policy receipt in the running Lab and resumes that session from APPROVAL_SETTLED', async () => {
  const f = setup({ autoApprove: true });
  const { handle } = gitlab(f.brain, f.relay);
  expect(await handle(issue)).toBe(204);
  expect(f.calls[0]).toMatchObject({ data: { outcome: 'gated', autoApproved: true, receipt: f.r } });
  expect(f.onDispatchReceipt).toHaveBeenCalledExactlyOnceWith(f.p, f.r, undefined);
  const [wake] = f.enqueueWakeup.mock.calls[0];
  expect(wake).toMatchObject({ kind: 'APPROVAL_SETTLED', caseId: 'case', payload: { proposalId: f.p.id, receipt: f.r } });
  f.claimNextWakeup.mockResolvedValueOnce({ ...wake, generation: 1, wakeupId: 'wake', dshMessageId: 'resume' });
  expect(await handle.drainWakeups()).toBe(1);
  expect(f.settleWakeup).toHaveBeenCalledOnce();
  expect(f.clearRejectedDigests).toHaveBeenCalledOnce();
  expect(f.inputs).toEqual(['Release alpha\n\nKeep beta unchanged', expect.stringContaining(f.p.id)]);
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(openLab).toHaveBeenCalledOnce();
});

it.each(['GITLAB_TRANSIENT', 'MIRROR_SYNC_FAILED'])('releases a pre-mutation %s and reuses the signed running note', async code => {
  vi.useFakeTimers();
  const ask = vi.fn().mockImplementationOnce(async () => {
    await vi.advanceTimersByTimeAsync(2000);
    throw Error(code);
  }).mockResolvedValueOnce('recovered');
  const g = gitlab({ ask } as unknown as Colleague);
  expect(await g.drain()).toBe(1);
  expect(g.markFailed).toHaveBeenCalledExactlyOnceWith('issue', expect.any(String), code);
  expect(g.markDone).not.toHaveBeenCalled();
  expect(g.row.state).toBe('PENDING');
  expect(verifyReply(g.notes[0].body, signingKey)).toMatchObject({ phase: 'running', status: 'working' });
  await vi.advanceTimersByTimeAsync(60_000);
  expect(g.updateNote).not.toHaveBeenCalled();
  expect(await g.drain()).toBe(1);
  expect(g.markDone).toHaveBeenCalledExactlyOnceWith('issue', expect.any(String), false);
  expect(g.row.state).toBe('DELIVERED');
  expect(g.createNote).toHaveBeenCalledOnce();
  expect(g.updateNote).toHaveBeenCalledOnce();
  expect(verifyReply(g.notes[0].body, signingKey)).toMatchObject({ phase: 'sealed', status: 'done' });
  expect(g.notes[0].body).toContain('recovered');
});

it('does not requeue an interrupted turn after a settled dispatch', async () => {
  const f = setup({ autoApprove: true, failAfterDispatch: true });
  const g = gitlab(f.brain, f.relay);
  await g.drain();
  expect(f.onDispatchReceipt).toHaveBeenCalledExactlyOnceWith(f.p, f.r, undefined);
  expect(g.markFailed).not.toHaveBeenCalled();
  expect(g.markDone).toHaveBeenCalledExactlyOnceWith('issue', expect.any(String), false);
  expect(verifyReply(g.notes[0].body, signingKey)).toMatchObject({ phase: 'sealed', status: 'blocked' });
});

it('seals a blocked reply without replay when receipt settlement hits a database error', async () => {
  const f = setup({ autoApprove: true });
  const g = gitlab(f.brain, f.relay);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  f.enqueueWakeup.mockRejectedValueOnce(Error('ER_LOCK_DEADLOCK'));
  expect(await g.drain()).toBe(1);
  expect(warn).toHaveBeenCalledWith('TURN_POST_MUTATION_ERROR', 'ER_LOCK_DEADLOCK');
  expect(g.markFailed).not.toHaveBeenCalled();
  expect(g.markDone).toHaveBeenCalledExactlyOnceWith('issue', expect.any(String), false);
  expect(g.notes).toHaveLength(1);
  expect(verifyReply(g.notes[0].body, signingKey)).toMatchObject({ phase: 'sealed', status: 'blocked' });
  expect(g.notes[0].body).toContain('切勿盲目重发');
  expect(await g.drain()).toBe(0);
  expect(f.inputs).toHaveLength(1);
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it('preserves the sealed answer when GitLab accepted the final note but lost its response', async () => {
  const f = setup({ autoApprove: true });
  const g = gitlab(f.brain, f.relay);
  const post = g.createNote.getMockImplementation()!;
  g.createNote.mockImplementationOnce(async (...args) => {
    await post(...args);
    throw Error('GITLAB_TRANSIENT');
  });
  await g.drain();
  expect(g.createNote).toHaveBeenCalledOnce();
  expect(g.updateNote).not.toHaveBeenCalled();
  expect(verifyReply(g.notes[0].body, signingKey)).toMatchObject({ phase: 'sealed', status: 'done' });
  expect(g.markFailed).not.toHaveBeenCalled();
  expect(await g.drain()).toBe(0);
  expect(f.inputs).toHaveLength(1);
});

it('reuses the final outbox key if the enqueue acknowledgement is lost after a write', async () => {
  const f = setup({ autoApprove: true });
  const enqueue = vi.fn().mockRejectedValueOnce(Error('CONNECTION_LOST'));
  const outbox = { enqueue, claimNext: vi.fn() } as unknown as DeliveryOutbox;
  const g = gitlab(f.brain, f.relay, { outbox });
  await g.drain();
  expect(enqueue).toHaveBeenCalledTimes(2);
  const [[original], [fallback]] = enqueue.mock.calls;
  expect(fallback.dedupKey).toBe(original.dedupKey);
  expect(verifyReply(original.payload.body, signingKey)?.status).toBe('done');
  expect(verifyReply(fallback.payload.body, signingKey)?.status).toBe('blocked');
  expect(g.markFailed).not.toHaveBeenCalled();
  expect(await g.drain()).toBe(0);
  expect(f.inputs).toHaveLength(1);
});

it('does not replay a delegated commit when both the response and reconciliation are unavailable', async () => {
  const f = setup();
  Object.assign(f.p, { autoApproveEligible: true, autoApproveRuleId: 'rule' });
  const commit = vi.fn().mockRejectedValue(Error('GATEWAY_UNAVAILABLE'));
  const reconcile = vi.fn().mockRejectedValue(Error('GATEWAY_UNAVAILABLE'));
  Object.assign(f.brain.gateway!, { authorizeByPolicy: () => 'grant', commit, reconcile });
  const g = gitlab(f.brain, f.relay);
  await g.drain();
  expect(commit).toHaveBeenCalledExactlyOnceWith(f.p.id, 'grant');
  expect(reconcile).toHaveBeenCalledExactlyOnceWith(f.p.effectId);
  expect(g.markFailed).not.toHaveBeenCalled();
  expect(verifyReply(g.notes[0].body, signingKey)).toMatchObject({ phase: 'sealed', status: 'blocked' });
  expect(await g.drain()).toBe(0);
  expect(f.inputs).toHaveLength(1);
});

it.each([
  ['interrupted write', 'GATEWAY_UNAVAILABLE', 0],
  ['dispatch receipt persistence', 'ER_LOCK_DEADLOCK', 1],
  ['settlement', 'ER_LOCK_DEADLOCK', 2],
  ['delivery', 'GITLAB_TRANSIENT', 1],
] as const)('settles an unattended wakeup once after %s fails', async (failure, code, attempts) => {
  const interrupted = failure === 'interrupted write';
  const f = setup({ unattended: true, autoApprove: !interrupted, failAfterDispatch: interrupted });
  if (interrupted) f.dispatch.mockRejectedValueOnce(Error('GATEWAY_UNAVAILABLE'));
  if (failure === 'dispatch receipt persistence') f.onDispatchReceipt.mockRejectedValueOnce(Error('ER_LOCK_DEADLOCK'));
  if (failure === 'settlement') f.enqueueWakeup.mockRejectedValueOnce(Error('ER_LOCK_DEADLOCK'));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const deliver = vi.fn().mockRejectedValue(Error('GITLAB_TRANSIENT'));
  const g = gitlab(f.brain, f.relay, { onUnattendedWakeup: (record, wake) => handleUnattendedWakeup(record, wake, {
    brain: f.brain, relay: f.relay, server: g.handle, verifyUnattended: async () => true, deliver,
  }) });
  f.claimNextWakeup.mockResolvedValueOnce({ caseId: 'case', wakeupId: 'wake', generation: 1,
    kind: 'WATCH_MATCH', payload: { summary: 'resume' } });
  expect(await g.handle.drainWakeups()).toBe(1);
  expect(warn).toHaveBeenCalledWith('UNATTENDED_POST_MUTATION_ERROR', code);
  expect(f.releaseWakeupLease).not.toHaveBeenCalled();
  expect(f.settleWakeup).toHaveBeenCalledExactlyOnceWith('wake', expect.any(String), 1);
  expect(f.enqueueWakeup).toHaveBeenCalledTimes(attempts);
  if (attempts === 2) expect(f.enqueueWakeup.mock.calls[1]).toEqual(f.enqueueWakeup.mock.calls[0]);
  expect(deliver).toHaveBeenCalledTimes(failure === 'delivery' ? 1 : 0);
  expect(await g.handle.drainWakeups()).toBe(0);
  expect(f.inputs).toHaveLength(1);
  expect(f.dispatch).toHaveBeenCalledOnce();
});

it.each([true, false])('never reruns a write on final audience failure or redelivery (interrupted Lab = %s)', async failAfterDispatch => {
  const f = setup({ autoApprove: true, failAfterDispatch });
  const g = gitlab(f.brain, f.relay);
  f.onDispatchReceipt.mockImplementation(() => {
    g.resolveWriteAudience.mockResolvedValue({ verified: false, reason: 'GITLAB_TRANSIENT' });
  });
  await g.drain();
  expect(f.onDispatchReceipt).toHaveBeenCalledOnce();
  expect(g.createNote).not.toHaveBeenCalled();
  expect(g.markFailed).not.toHaveBeenCalled();
  expect(await g.drain()).toBe(0);
  // Redeliver the exact same webhook after GitLab audience recovers: Lab must not rerun, and blocked recovery reply seals.
  g.resolveWriteAudience.mockResolvedValue({ verified: true, level: owner.audience, internal: false });
  expect(await g.handle(issue)).toBe(204);
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(f.inputs).toHaveLength(1);
  expect(verifyReply(g.notes[0].body, signingKey)).toMatchObject({ phase: 'sealed', status: 'blocked' });
});

it('does not retry a turn after an automatic write or an uncertain send', async () => {
  for (const result of [
    { outcome: 'executed', tier: 'AUTO', read: false, status: 201, data: {}, observedAt: new Date().toISOString(), taintLevel: 'internal' },
    { outcome: 'denied', tier: 'DENY', reason: 'SEND_UNCERTAIN' },
  ] as const) {
    const f = setup({ failAfterDispatch: true });
    f.dispatch.mockReturnValueOnce(result);
    const g = gitlab(f.brain, f.relay);
    await g.drain();
    expect(f.dispatch).toHaveBeenCalledOnce();
    expect(g.markFailed).not.toHaveBeenCalled();
    expect(g.row.state).toBe('DELIVERED');
  }
});

it('does not requeue an interrupted write RPC with no result', async () => {
  const f = setup({ failAfterDispatch: true });
  f.dispatch.mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } }));
  const g = gitlab(f.brain, f.relay);
  await g.drain();
  expect(f.dispatch).toHaveBeenCalledOnce();
  expect(g.markFailed).not.toHaveBeenCalled();
  expect(g.row.state).toBe('DELIVERED');
});

it('retries transient audience checks and rejects a permanent mismatch before opening a Lab', async () => {
  const ask = vi.fn();
  const g = gitlab({ ask } as unknown as Colleague);
  g.resolveWriteAudience.mockResolvedValueOnce({ verified: false, reason: 'GITLAB_TRANSIENT' })
    .mockResolvedValueOnce({ verified: false, reason: 'THREAD_MISMATCH' });
  await g.drain();
  expect(g.checkSpeakerAccess).toHaveBeenCalledWith(1, 7, 20, { throwOnTransient: true });
  expect(g.markFailed).toHaveBeenCalledExactlyOnceWith('issue', expect.any(String), 'GITLAB_TRANSIENT');
  await g.drain();
  expect(g.markDone).toHaveBeenCalledExactlyOnceWith('issue', expect.any(String), true);
  expect(ask).not.toHaveBeenCalled();
  expect(g.createNote).not.toHaveBeenCalled();
});

it('backs off a wakeup on transient access checks but settles lost access permanently', async () => {
  const f = setup();
  const g = gitlab(f.brain, f.relay);
  const wake = { caseId: 'case', wakeupId: 'wake', generation: 1, kind: 'WATCH_MATCH', payload: { summary: 'resume' } };
  g.resolveWriteAudience.mockResolvedValueOnce({ verified: false, reason: 'GITLAB_TRANSIENT' });
  f.claimNextWakeup.mockResolvedValueOnce(wake);
  await g.handle.drainWakeups();
  expect(g.checkSpeakerAccess).toHaveBeenCalledWith(1, 7, 20, { throwOnTransient: true });
  expect(f.releaseWakeupLease).toHaveBeenCalledExactlyOnceWith('wake', expect.any(String), 1, 10_000, undefined,
    { errorCode: 'GITLAB_TRANSIENT' });
  expect(f.settleWakeup).not.toHaveBeenCalled();
  g.checkSpeakerAccess.mockResolvedValueOnce(false);
  f.claimNextWakeup.mockResolvedValueOnce({ ...wake, generation: 2 });
  await g.handle.drainWakeups();
  expect(f.settleWakeup).toHaveBeenCalledExactlyOnceWith('wake', expect.any(String), 2);
  expect(openLab).not.toHaveBeenCalled();
});

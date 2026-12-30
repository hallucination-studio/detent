import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { expect, it, vi } from 'vitest';
import { hubGovernanceSchema, type GatewayService } from '../../executor/contracts.ts';
import type { CaseRecord, RelayStore, WakeupFilter } from '../../executor/relay/store.ts';
import type { ReconcileQueue } from '../../executor/relay/control-plane.ts';
import { createGatewayRpcHandler } from '../../executor/service.ts';
import { acceptsUnattended, commitOnce, createChannelEngine, isCaseUnattendedBudgetAllowed, settleProposalAndContinue, tryDelegatedAutoApprove, wakeupPrompt } from '../engine.ts';
import { createRemoteGatewayClient } from '../executor.ts';
import { owner, proposal, receipt } from './fixtures.ts';

it.each(['?', '#'])('rejects a gateway URL ending in %s', delimiter => {
  expect(() => createRemoteGatewayClient('https://gateway.example/' + delimiter, crypto.randomUUID()))
    .toThrow('INVALID_GATEWAY_URL');
});

function stores() {
  const enqueue = vi.fn();
  const enqueueWakeup = vi.fn<RelayStore['enqueueWakeup']>();
  const ensureCase = vi.fn(async (_input: Parameters<RelayStore['ensureCase']>[0]) => ({ caseId: 'case' }));
  return { enqueue, enqueueWakeup, ensureCase,
    relay: { ensureCase, enqueueWakeup } as unknown as RelayStore,
    reconcileQueue: { enqueue } as unknown as ReconcileQueue };
}

it.each(['confirmed', 'failed', 'unknown', 'partial', 'stale'] as const)(
  'resumes the original case with an exact %s receipt, even when watches are outstanding', async status => {
    const p = proposal({ environment: 'prod' }), r = receipt(p, status);
    const deps = stores();
    await settleProposalAndContinue(p, r, { ...deps, sharedThreadSessions: true, sourceNoteId: 41 });
    const input = deps.enqueueWakeup.mock.calls[0][0];
    expect(input).toMatchObject({ caseId: 'case', kind: 'APPROVAL_SETTLED',
      payload: { summary: r.summary, proposalId: p.id, data: { speakerId: owner.speakerId, sourceNoteId: 41 } } });
    expect(input.payload.receipt).toStrictEqual(r);
    expect(input.payload.data).toMatchObject({ project: 'app', environment: 'prod' });
    expect(wakeupPrompt(input.payload)).toContain('project=app, environment=prod');
    expect(wakeupPrompt(input.payload)).toContain(JSON.stringify(r));
    expect(deps.ensureCase).toHaveBeenCalledWith(expect.objectContaining({ originChannel: 'gitlab', speakerId: 'shared-thread' }));
    expect(deps.enqueue).toHaveBeenCalledTimes(['unknown', 'partial'].includes(status) ? 1 : 0);
    if (deps.enqueue.mock.calls.length) expect(deps.enqueue.mock.calls[0][0]).toMatchObject({ proposalId: p.id, effectId: p.effectId });
  });

it('rejects mismatched receipts and does not wake on waiting', async () => {
  const deps = stores(), p = proposal();
  await settleProposalAndContinue(p, receipt(p, 'waiting'), deps);
  await expect(settleProposalAndContinue(p, { ...receipt(p), effectId: 'wrong' }, deps)).rejects.toThrow('RECEIPT_MISMATCH');
  expect(deps.enqueueWakeup).not.toHaveBeenCalled();
});

it('requires explicit policy eligibility, rule, budget and no prior vote, then commits once', async () => {
  const p = proposal({ autoApproveEligible: true, autoApproveRuleId: 'rule' }), r = receipt(p);
  const authorizeByPolicy = vi.fn(() => 'grant'), commit = vi.fn(() => r), settle = vi.fn();
  const voted = vi.fn(() => false);
  const bound = vi.fn(() => false);
  const gateway = { voted, bound, authorizeByPolicy, commit } as unknown as GatewayService;
  const attempt = (candidate = p, caseRecord?: CaseRecord) =>
    tryDelegatedAutoApprove({ gateway, proposal: candidate, caseRecord, settle });
  await attempt({ ...p, autoApproveEligible: false });
  await attempt({ ...p, autoApproveRuleId: undefined });
  await attempt(p, { budget: { repairCommits: 3, maxRepairCommits: 3 } } as CaseRecord);
  expect(voted).not.toHaveBeenCalled();
  bound.mockReturnValueOnce(true);
  await attempt();
  voted.mockReturnValueOnce(true);
  await attempt();
  expect(authorizeByPolicy).not.toHaveBeenCalled();
  expect(await attempt()).toBe(r);
  expect(authorizeByPolicy).toHaveBeenCalledExactlyOnceWith(p.id, 'rule');
  expect(commit).toHaveBeenCalledExactlyOnceWith(p.id, 'grant');
  expect(settle).toHaveBeenCalledExactlyOnceWith(p, r);
});

it.each(['POLICY_NOT_DELEGATED', 'BUDGET_EXCEEDED'])('falls back to human approval when gateway RPC returns %s', async code => {
  const proposalToCheck = proposal({ autoApproveEligible: true, autoApproveRuleId: 'rule' });
  const commit = vi.fn(), settle = vi.fn();
  const authorizeByPolicy = vi.fn(() => { throw Error(code); });
  const token = crypto.randomUUID();
  const service = { voted: () => false, bound: () => false, authorizeByPolicy, commit };
  const handle = createGatewayRpcHandler(service as unknown as GatewayService, token);
  const gateway = createRemoteGatewayClient('https://gateway.example', token, async (url, init) => {
    const req = Object.assign(Readable.from([Buffer.from(String(init?.body))]), {
      url: new URL(String(url)).pathname, method: init?.method, headers: init?.headers,
    });
    let response: Response | undefined;
    const res = { writeHead(status: number) {
      return { end(body: string) { response = new Response(body, { status }); } };
    } };
    await handle(req as IncomingMessage, res as ServerResponse);
    if (!response) throw Error('MISSING_RESPONSE');
    return response;
  });
  expect(await tryDelegatedAutoApprove({ gateway, proposal: proposalToCheck, settle })).toBeUndefined();
  expect(authorizeByPolicy).toHaveBeenCalledExactlyOnceWith(proposalToCheck.id, 'rule');
  expect(commit).not.toHaveBeenCalled();
  expect(settle).not.toHaveBeenCalled();
});

it('validates the entire batch before recording rejections and wakes once at the highest level', async () => {
  const deps = stores();
  const p = proposal(), q = proposal({ id: 'D-4444AAAA', level: 'confidential' });
  const rejection = { rejectedBy: 'reviewer', reason: 'missing rollback', rejectedAt: new Date().toISOString() };
  const resetReviewCycle = vi.fn(), recordRejectedDigest = vi.fn(), reopenWaitingCase = vi.fn();
  const claimNextWakeup = vi.fn(), handleWakeup = vi.fn();
  Object.assign(deps.relay, { resetReviewCycle, recordRejectedDigest, reopenWaitingCase, claimNextWakeup,
    getCase: async () => ({ ...owner, originChannel: owner.channel, caseId: 'case', status: 'WAITING_APPROVAL' }),
    markWakeupAdmitted: vi.fn(), settleWakeup: vi.fn() });
  const engine = createChannelEngine({ ...owner, ...deps, handleWakeup });
  try {
    await expect(engine.settleBatchAndContinue([])).rejects.toThrow('EMPTY_BATCH');
    await expect(engine.settleBatchAndContinue([{ proposal: p, rejection }, { proposal: q, receipt: receipt(p) }]))
      .rejects.toThrow('RECEIPT_MISMATCH');
    await expect(engine.settleBatchAndContinue([{ proposal: p, rejection },
      { proposal: { ...q, owner: { ...owner, topic: 'other' } }, rejection }])).rejects.toThrow('CASE_BINDING_MISMATCH');
    expect(deps.ensureCase).not.toHaveBeenCalled();
    await engine.settleBatchAndContinue([{ proposal: p, rejection }, { proposal: q, receipt: receipt(q, 'unknown') }]);
    expect(deps.enqueue).toHaveBeenCalledOnce();
    expect(resetReviewCycle).toHaveBeenCalledOnce();
    expect(recordRejectedDigest).toHaveBeenCalledExactlyOnceWith('case', p.requestDigest, rejection.reason);
    expect(deps.enqueueWakeup).toHaveBeenCalledOnce();
    const batch = deps.enqueueWakeup.mock.calls[0][0];
    expect(batch.payload.data).toMatchObject({ level: 'confidential' });
    for (const fact of [p.id, q.id, 'unknown', rejection.reason]) expect(wakeupPrompt(batch.payload)).toContain(fact);
    await engine.settleRejectionAndContinue(p, rejection);
    const single = deps.enqueueWakeup.mock.calls[1][0];
    expect(single.payload.rejection).toEqual({ ...rejection, proposalId: p.id });
    expect(wakeupPrompt(single.payload)).toContain('提案 ' + p.id + ' 已被审批人 reviewer 拒绝');
    expect(wakeupPrompt(single.payload)).toContain('相同请求参数');
    claimNextWakeup.mockResolvedValueOnce({ ...batch, wakeupId: '1' }).mockResolvedValueOnce({ ...single, wakeupId: '2' })
      .mockResolvedValueOnce({ ...batch, wakeupId: '3', payload: { ...batch.payload,
        data: { ...batch.payload.data as object, level: owner.audience } } });
    expect(await engine.drainWakeups()).toBe(3);
    expect(handleWakeup.mock.calls.map(([, w]) => w.wakeupId)).toEqual(['2', '3']);
    expect(reopenWaitingCase).toHaveBeenCalledTimes(2);
    expect(reopenWaitingCase).toHaveBeenCalledBefore(handleWakeup);
  } finally { await engine.close(); }
});

it('resolves an ambiguous send using the effect and never replays the grant', async () => {
  const p = proposal(), r = receipt(p, 'unknown');
  const commit = vi.fn().mockRejectedValue(Error('timeout'));
  const reconcile = vi.fn().mockResolvedValue(r);
  const gateway = { commit, receipt: vi.fn(), reconcile } as unknown as GatewayService;
  expect(await commitOnce(gateway, p, 'grant')).toBe(r);
  expect(commit).toHaveBeenCalledOnce();
  expect(reconcile).toHaveBeenCalledExactlyOnceWith(p.effectId);
});

it('claims only its own jobs and enqueues continuation before card publication on final lookup', async () => {
  const deps = stores(), p = proposal(), r = receipt(p);
  const reconcile = vi.fn(() => r), settle = vi.fn(), update = vi.fn();
  const claimNext = vi.fn().mockResolvedValueOnce({ proposalId: p.id, effectId: p.effectId, jobId: 'j',
    channel: owner.channel, permissionDomain: owner.permissionDomain, attempts: 5, expiresAt: new Date(0).toISOString() });
  const worker = createChannelEngine({ ...owner, relay: deps.relay,
    gateway: { proposal: () => p, reconcile } as unknown as GatewayService, handleWakeup: vi.fn(),
    reconcileQueue: { claimNext, settle } as unknown as ReconcileQueue, onReconcileUpdate: update });
  expect(await worker.drainReconciles()).toBe(1);
  expect(claimNext.mock.calls[0][3]).toEqual({ channels: ['gitlab'], permissionDomain: 'ops' });
  expect(reconcile).toHaveBeenCalledExactlyOnceWith(p.effectId);
  expect(deps.enqueueWakeup).toHaveBeenCalledBefore(update);
  expect(settle).toHaveBeenCalledWith('j', expect.any(String), 'confirmed');
  await worker.close();
});

it('uses authenticated gateway RPC without forwarding remote diagnostics', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ ok: true, value: null }))
    .mockResolvedValueOnce(Response.json({ ok: false, code: 'private detail' }, { status: 400 }));
  const token = crypto.randomUUID();
  const gateway = createRemoteGatewayClient('https://gateway.example', token, send);
  expect(await gateway.receipt('D-1234ABCD')).toBeUndefined();
  expect(send.mock.calls[0]).toMatchObject(['https://gateway.example/rpc', {
    headers: { authorization: 'Bearer ' + token }, redirect: 'error',
    body: JSON.stringify({ method: 'receipt', args: ['D-1234ABCD'] }),
  }]);
  await expect(gateway.commit('D-1234ABCD', 'grant')).rejects.toThrow('GATEWAY_UNAVAILABLE');
  expect(send).toHaveBeenCalledTimes(2);
});

it('passes the protection hold code through the gateway client', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: false, code: 'PROTECTION_HELD' }, { status: 400 }));
  const gateway = createRemoteGatewayClient('https://gateway.example', crypto.randomUUID(), send);
  await expect(gateway.authorizeVote('D-1234ABCD', 'vote')).rejects.toThrow('PROTECTION_HELD');
});

it('keeps shared approval and engine code vendor independent', () => {
  for (const name of ['engine', 'approvals'])
    expect(readFileSync('channels/' + name + '.ts', 'utf8')).not.toMatch(/gitlab|jumpserver|argocd/i);
});

it('continues an admitted shared thread as the original speaker with the signed receipt intact', async () => {
  const p = proposal(), r = receipt(p, 'unknown'), deps = stores();
  await settleProposalAndContinue(p, r, { relay: deps.relay, sharedThreadSessions: true });
  const [input] = deps.enqueueWakeup.mock.calls[0];
  const markWakeupAdmitted = vi.fn(), settleWakeup = vi.fn(), resume = vi.fn();
  const relay = {
    claimNextWakeup: vi.fn().mockResolvedValueOnce({ ...input, generation: 3, wakeupId: 'event' }),
    getCase: vi.fn().mockResolvedValue({ ...deps.ensureCase.mock.calls[0][0], speakerId: 'shared-thread' }),
    markWakeupAdmitted, settleWakeup,
  } as unknown as RelayStore;
  const worker = createChannelEngine({ ...owner, relay, async handleWakeup(c, wake, admit) {
    await admit();
    resume(c.speakerId, wake.payload.receipt);
  } });
  try {
    expect(await worker.drainWakeups()).toBe(1);
    expect(resume).toHaveBeenCalledExactlyOnceWith(owner.speakerId, r);
    expect(markWakeupAdmitted).toHaveBeenCalledBefore(resume);
    expect(settleWakeup).toHaveBeenCalledAfter(resume);
  } finally { await worker.close(); }
});

it('skips busy cases, accepts new work during a drain and resumes each case in order', async () => {
  const queue = ['a1', 'a2', 'b1'];
  const claimNextWakeup = vi.fn(async (_worker, _lease, _now, filter: WakeupFilter) => {
    const index = queue.findIndex(id => !filter.excludeCaseIds?.includes(id[0]));
    if (index < 0) return;
    const [wakeupId] = queue.splice(index, 1);
    return { wakeupId, caseId: wakeupId[0], kind: 'WATCH_MATCH', generation: 1 };
  });
  const relay = { claimNextWakeup, getCase: async () => ({ ...owner, originChannel: owner.channel }),
    markWakeupAdmitted: vi.fn(), settleWakeup: vi.fn() } as unknown as RelayStore;
  const release = Promise.withResolvers<void>();
  const turns: string[] = [];
  const engine = createChannelEngine({ ...owner, relay, maxConcurrentTurns: 2, async handleWakeup(_, wake) {
    turns.push(wake.wakeupId);
    if (wake.wakeupId === 'a1') await release.promise;
  } });
  try {
    const drain = engine.drainWakeups();
    await expect.poll(() => claimNextWakeup.mock.calls.length).toBe(3);
    expect(turns).toEqual(['a1', 'b1']);
    expect(claimNextWakeup.mock.calls[0][3]).not.toHaveProperty('excludeCaseIds');
    expect(claimNextWakeup.mock.calls[1][3].excludeCaseIds).toEqual(['a']);
    expect(await engine.drainWakeups('a')).toBe(0);
    expect(claimNextWakeup).toHaveBeenCalledTimes(3);
    queue.push('c1');
    expect(engine.drainWakeups()).toBe(drain);
    await expect.poll(() => turns).toEqual(['a1', 'b1', 'c1']);
    release.resolve();
    expect(await drain).toBe(4);
    expect(turns).toEqual(['a1', 'b1', 'c1', 'a2']);
    expect(claimNextWakeup.mock.calls.at(-1)![3]).not.toHaveProperty('excludeCaseIds');
  } finally {
    release.resolve();
    await engine.close();
  }
});

it('serializes overlapping claims for one case and waits for targeted wakeups on close', async () => {
  const wake = { caseId: 'a', kind: 'WATCH_MATCH', generation: 1 };
  const claimNextWakeup = vi.fn().mockResolvedValueOnce({ ...wake, wakeupId: 'one' })
    .mockResolvedValueOnce({ ...wake, wakeupId: 'two' });
  const settleWakeup = vi.fn();
  const relay = { claimNextWakeup, getCase: async () => ({ ...owner, originChannel: owner.channel }),
    markWakeupAdmitted: vi.fn(), settleWakeup } as unknown as RelayStore;
  const release = Promise.withResolvers<void>();
  const turns: string[] = [];
  const engine = createChannelEngine({ ...owner, relay, async handleWakeup(_, wake) {
    turns.push(wake.wakeupId);
    if (wake.wakeupId === 'one') await release.promise;
  } });
  // Both claims start before either has registered its case.
  const first = engine.drainWakeups('a'), second = engine.drainWakeups('a');
  const closed = vi.fn();
  try {
    await expect.poll(() => turns.length).toBe(1);
    expect(claimNextWakeup.mock.calls[0][3]).toMatchObject({ caseId: 'a' });
    const closing = engine.close().then(closed);
    await new Promise(resolve => setImmediate(resolve));
    expect(closed).not.toHaveBeenCalled();
    expect(turns).toEqual(['one']);
    release.resolve();
    await closing;
    expect(turns).toEqual(['one', 'two']);
    expect(settleWakeup).toHaveBeenCalledTimes(2);
    expect(await Promise.all([first, second])).toEqual([1, 1]);
    expect(await engine.drainWakeups()).toBe(0);
    expect(claimNextWakeup).toHaveBeenCalledTimes(2);
  } finally {
    release.resolve();
    await engine.close();
  }
});

it('stops a drain when a released wakeup is immediately reclaimed', async () => {
  const wake = { caseId: 'a', wakeupId: 'retry', kind: 'WATCH_MATCH', generation: 1 };
  const claimNextWakeup = vi.fn().mockResolvedValueOnce(wake).mockResolvedValueOnce({ ...wake, generation: 2 })
    .mockRejectedValue(Error('unexpected repeated claim'));
  const releaseWakeupLease = vi.fn().mockResolvedValue('RELEASED');
  const relay = { claimNextWakeup, getCase: async () => ({ ...owner, originChannel: owner.channel }),
    releaseWakeupLease } as unknown as RelayStore;
  const handleWakeup = vi.fn().mockRejectedValue(Error('SESSION_WRITER_BUSY'));
  const engine = createChannelEngine({ ...owner, relay, maxConcurrentTurns: 1, handleWakeup });
  try {
    expect(await engine.drainWakeups()).toBe(1);
    expect(claimNextWakeup).toHaveBeenCalledTimes(2);
    expect(handleWakeup).toHaveBeenCalledOnce();
    expect(releaseWakeupLease).toHaveBeenCalledExactlyOnceWith('retry', expect.any(String), 1, 3000,
      undefined, { errorCode: 'SESSION_WRITER_BUSY' });
  } finally { await engine.close(); }
});

it('polls each due watch before expiry and times out only the inconclusive sample', async () => {
  const satisfyWatch = vi.fn(async () => ({ inserted: true }));
  const relay = {
    listDueOrOverdueWatches: async () => ['finished', 'pending'].map(watchId => ({
      caseId: 'c', watch: { watchId, createdAt: 'now', kind: 'http_poll', metadata: { approvedPlanId: 'D-1234ABCD' } }, timedOut: true,
    })),
    getCase: async () => ({ permissionDomain: owner.permissionDomain, originChannel: owner.channel }),
    satisfyWatch, claimNextWakeup: vi.fn(),
  } as unknown as RelayStore;
  const engine = createChannelEngine({ ...owner, relay, handleWakeup: vi.fn(),
    checkLiveWatch: async watch => ({ terminal: watch.watchId === 'finished', summary: 'state' }) });
  try {
    expect(await engine.pollWatches()).toBe(2);
    expect(satisfyWatch.mock.calls).toMatchObject([
      ['c', 'finished', { kind: 'WATCH_MATCH', payload: { approvedPlanId: 'D-1234ABCD' } }],
      ['c', 'pending', { kind: 'OVERDUE_POLL', payload: { approvedPlanId: 'D-1234ABCD' } }],
    ]);
  } finally { await engine.close(); }
});

it('lets a prepaid third repair finish without admitting another, expired or blocked repair', () => {
  const budget = { repairCommits: 3, maxRepairCommits: 3, maxElapsedMs: 1000, startedAt: new Date(0).toISOString() };
  const record = { status: 'ACTIVE', budget } as CaseRecord;
  expect(isCaseUnattendedBudgetAllowed(record, 900, true)).toBe(true);
  expect(isCaseUnattendedBudgetAllowed(record, 900)).toBe(false);
  expect(isCaseUnattendedBudgetAllowed(record, 1000, true)).toBe(false);
  expect(isCaseUnattendedBudgetAllowed({ ...record, status: 'BLOCKED' }, 900, true)).toBe(false);
});

it('accepts legitimate schedule and webhook rooms without brittle topic traps while enforcing ceilings', () => {
  const gov = hubGovernanceSchema.parse({
    projects: { app: { owners: ['ops'], repos: [1], audience: 'internal' } },
    wakeups: [
      { kind: 'schedule', id: 'daily', project: 'app', cron: '0 9 * * *', prompt: 'check', audience: 'internal' },
      { kind: 'webhook', id: 'alerts', source: 'monitor', project: 'learn', prompt: 'inspect', audience: 'internal' },
      { kind: 'schedule', id: 'paused', cron: '0 9 * * *', prompt: 'skip', enabled: false },
    ],
  });
  const base = { permissionDomain: 'ops', internal: false, audience: 'internal' as const };
  expect(acceptsUnattended({ ...base, channel: 'schedule', projectId: 'app', threadScope: 'daily',
    topic: 'custom/daily', speakerId: 'system:scheduler' }, gov)).toBe(true);
  expect(acceptsUnattended({ ...base, channel: 'webhook', projectId: 'learn', threadScope: 'alerts',
    topic: 'webhook/custom', speakerId: 'system:webhook:monitor' }, gov)).toBe(true);
  expect(acceptsUnattended({ ...base, channel: 'schedule', projectId: 'app', threadScope: 'daily',
    topic: 'schedule/daily/1', speakerId: 'system:scheduler', audience: 'public' }, gov)).toBe(true);
  expect(acceptsUnattended({ ...base, channel: 'schedule', projectId: 'app', threadScope: 'daily',
    topic: 'schedule/daily/1', speakerId: 'system:scheduler', audience: 'restricted' }, gov)).toBe(false);
  expect(acceptsUnattended({ ...base, channel: 'schedule', projectId: 'app', threadScope: 'daily',
    topic: 'schedule/daily/1', speakerId: 'system:scheduler', internal: true }, gov)).toBe(false);
  expect(acceptsUnattended({ ...base, channel: 'schedule', projectId: 'hub', threadScope: 'paused',
    topic: 'schedule/paused/1', speakerId: 'system:scheduler' }, gov)).toBe(false);
  expect(acceptsUnattended({ ...base, channel: 'webhook', projectId: 'learn', threadScope: 'alerts',
    topic: 'webhook/monitor/alerts/1', speakerId: 'system:webhook:other' }, gov)).toBe(false);
});

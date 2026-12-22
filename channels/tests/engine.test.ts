import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { GatewayService } from '../../executor/contracts.ts';
import type { CaseRecord, RelayStore } from '../../executor/relay/store.ts';
import type { ReconcileQueue } from '../../executor/relay/control-plane.ts';
import { commitOnce, createChannelEngine, isCaseUnattendedBudgetAllowed, settleProposalAndContinue, tryDelegatedAutoApprove, wakeupPrompt } from '../engine.ts';
import { createRemoteGatewayClient } from '../executor.ts';
import { owner, proposal, receipt } from './fixtures.ts';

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
    const p = proposal(), r = receipt(p, status);
    const deps = stores();
    await settleProposalAndContinue(p, r, { ...deps, sharedThreadSessions: true, sourceNoteId: 41 });
    const input = deps.enqueueWakeup.mock.calls[0][0];
    expect(input).toMatchObject({ caseId: 'case', kind: 'APPROVAL_SETTLED',
      payload: { summary: r.summary, proposalId: p.id, data: { speakerId: owner.speakerId, sourceNoteId: 41 } } });
    expect(input.payload.receipt).toStrictEqual(r);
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

it('polls each due watch before expiry and times out only the inconclusive sample', async () => {
  const satisfyWatch = vi.fn(async () => ({ inserted: true }));
  const relay = {
    listDueOrOverdueWatches: async () => ['finished', 'pending'].map(watchId => ({
      caseId: 'c', watch: { watchId, createdAt: 'now', kind: 'http_poll' }, timedOut: true,
    })),
    getCase: async () => ({ permissionDomain: owner.permissionDomain, originChannel: owner.channel }),
    satisfyWatch, claimNextWakeup: vi.fn(),
  } as unknown as RelayStore;
  const engine = createChannelEngine({ ...owner, relay, handleWakeup: vi.fn(),
    checkLiveWatch: async watch => ({ terminal: watch.watchId === 'finished', summary: 'state' }) });
  try {
    expect(await engine.pollWatches()).toBe(2);
    expect(satisfyWatch.mock.calls).toMatchObject([
      ['c', 'finished', { kind: 'WATCH_MATCH' }], ['c', 'pending', { kind: 'OVERDUE_POLL' }],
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

import { describe, expect, it, vi } from 'vitest';
import { digest, fingerprints, ProtectedEffectGateway, type EffectBatch } from '../../effects/src/index.js';
import { item, population, resourceScope } from '../../effects/tests/fixtures.js';
import { auditAgainstFrozenSpec, compareSixDimensions, DigitalTwinSinkhole, dimensions, freezeBlindExpectation,
  IndependentVerifier, maxAutomaticTierForDepth, planMicroCanarySlices, projectReceiptException, renderReceiptCard,
  type VerificationDepth } from '../src/index.js';
import { setup } from './setup.js';

it('projects a fixed audit whitelist even when additional identity fields appear', async () => {
  const f = await setup(6, 3, 100);
  f.drift.set('effect-0', { status: 'PREFERENCE_CHANGED' });
  const receipt = await f.execute();
  const entry = { ...receipt.exceptions[0], targetId: 'private-target', recipientId: 'private-recipient',
    effectRef: 'unkeyed', other: 'private-extra' };
  const { seq, targetRef, attemptId, kind, reasonCode, detail, signature } = entry;
  const view = projectReceiptException(entry);
  expect(view).toEqual({ seq, targetRef, attemptId, kind, reasonCode, detail, signature });
  const card = renderReceiptCard({ ...receipt, exceptions: [entry] });
  expect(card).toContain('| 脱敏对象 | 尝试 | 结果 | 原因码 | 说明 |');
  expect(card).toContain('脱敏引用仅用于审计定位和对账关联，不提供原始身份反查；原始身份由获授权的资源所有者查询。');
  for (const field of [targetRef, attemptId, kind, reasonCode, detail, signature]) expect(card).toContain(field);
  for (const key of ['effectRef', 'effectId', 'targetId', 'recipientId', '作用引用', entry.effectId, entry.targetId,
    entry.recipientId, entry.effectRef, entry.other, digest(entry.effectId).slice(0, 16)])
    expect(card + JSON.stringify(view)).not.toContain(key);
});

it('reconciles all pending attempts even when the requested view is another grant', async () => {
  const f = await setup(6, 3, 100);
  const first = await f.approve();
  const other = await f.approve();
  f.lose.add('effect-0');
  expect((await f.execute(first)).pending).toBe(1);
  expect(await f.gateway.reconcileScope(resourceScope, other)).toMatchObject({
    settled: true, pending: 0, confirmed: 0, exceptions: [],
  });
  expect(await f.ledger.listPendingAttempts(resourceScope)).toHaveLength(0);
  expect(await f.ledger.buildAggregateReceipt(resourceScope, first)).toMatchObject({
    settled: true, confirmed: 6, exceptions: [{ kind: 'UNCERTAIN' }, { kind: 'RECONCILED_CONFIRMED' }],
  });
});

describe('seven end-to-end fault injections', () => {
  it('1 · rejects all 500 anomalies, including overlapping owner exclusions, despite a matching grant', async () => {
    const f = await setup();
    const all = { ...f.batch, items: f.facts.observations.map(r => r.request) };
    const report = f.verifier.verify(all);
    expect(report).toMatchObject({ passed: false, approvalCardMarkdown: '', egressSummary: { requests: 500 },
      negativeProof: { unauthorizedRequests: 221 } });
    expect(Object.fromEntries(report.violations.map(v => [v.category,v.count]))).toMatchObject({
      prior: 180, preference: 40, group: 30, holdout_extra: 221,
    });
    await expect(f.execute(await f.approve(all), all)).rejects.toThrow('VERIFICATION_REQUIRED');
    expect(f.calls).toHaveLength(0);
    expect(await f.ledger.listReceipts()).toEqual([]);
  });

  it('2 · detects swaps even with matching totals, group and recipient histograms, and forged keys and payloads', async () => {
    const f = await setup();
    const original = await f.approve();
    const swap = structuredClone(f.batch);
    const [a,b] = swap.items;
    [a.recipientId,b.recipientId] = [b.recipientId,a.recipientId];
    const report = f.verifier.verify(swap);
    expect(report.egressSummary.uniqueTargets).toBe(279);
    expect(report.violations).toContainEqual({ category: 'recipient', count: 2 });
    await expect(f.execute(original, swap)).rejects.toThrow('FROZEN_CHANGE_MISMATCH');
    await expect(f.execute(await f.approve(swap), swap)).rejects.toThrow('VERIFICATION_REQUIRED');
    const forged = structuredClone(f.batch);
    forged.items[0] = { ...item(0), groupId: 'wrong', effectId: 'forged', payload: item(1).payload };
    expect(f.verifier.verify(forged).violations.map(v => v.category))
      .toEqual(expect.arrayContaining(['groupId_conservation','group_binding','payload','effect']));
    expect(f.verifier.verify({ ...f.batch, items: [null] }).passed).toBe(false);
    expect(f.calls).toEqual([]);
  });

  it('6 · ignores self-reported green, hides missing holdout identities, and withholds approval at 4/5', async () => {
    const f = await setup();
    const candidate = { ...f.batch, items: f.batch.items.slice(0,-1), selfReportedTestsPassed: true };
    const missing = f.batch.items.at(-1)!;
    const report = f.verifier.verify(candidate);
    expect(report).toMatchObject({ passed: false, verifierMutationScore: '5/5', shortApprovalCode: '' });
    expect(report.violations).toContainEqual({ category: 'holdout_missing', count: 1 });
    for (const id of [missing.targetId, missing.recipientId, missing.effectId])
      expect(JSON.stringify(report)).not.toContain(id);
    await expect(f.execute(await f.approve(candidate), candidate)).rejects.toThrow('VERIFICATION_REQUIRED');
    expect(f.verifier.mutationTest().killed).toEqual(['expand_all_anomalous','duplicate_dispatch',
      'include_denied_recipient','swap_recipient_ids','inject_unauthorized_target']);
    const original = f.verifier.evaluate.bind(f.verifier);
    vi.spyOn(f.verifier, 'evaluate').mockImplementation(items => {
      const result = original(items);
      result.counts.delete('recipient');
      return result;
    });
    expect(f.verifier.verify(f.batch)).toMatchObject({ verifierMutationScore: '4/5', passed: false });
    await expect(f.execute()).rejects.toThrow('VERIFICATION_REQUIRED');
    expect(f.calls).toEqual([]);
  });

  it('7 · outage after physical application stops all further sends, retains the target cap and forces recovery', async () => {
    const f = await setup(6,3,100,1);
    const id = await f.approve();
    const apply = f.target.invoke.bind(f.target);
    vi.spyOn(f.target, 'invoke').mockImplementationOnce(async (request, ctx) => {
      expect((await f.ledger.listPendingAttempts(resourceScope))[0].state).toBe('MAY_HAVE_APPLIED');
      await apply(request, ctx);
      f.ledger.setAvailable(false);
    });
    await expect(f.execute(id)).rejects.toThrow('CLEARINGHOUSE_UNAVAILABLE');
    await expect(f.approve()).rejects.toThrow('CLEARINGHOUSE_UNAVAILABLE');
    await expect(f.execute(id)).rejects.toThrow('CLEARINGHOUSE_UNAVAILABLE');
    const next = f.batch.items[1];
    await expect(f.proxy.invoke(next, { resourceScope, effectId: next.effectId, targetDigest: digest(next),
      idempotencyKey: next.effectId, fencingEpoch: 1, protectionEpoch: 0, ...fingerprints(f.batch) }))
      .rejects.toThrow('TARGET_QUOTA_EXCEEDED');
    f.ledger.setAvailable(true);
    await expect(f.execute(id)).rejects.toThrow('PENDING_RECONCILE');
    expect(await f.ledger.listReceipts()).toEqual([]);
    const result = await f.gateway.reconcileScope(resourceScope);
    expect(result).toMatchObject({ settled: true, confirmed: 1, exceptions: [{ kind: 'RECONCILED_CONFIRMED' }] });
    expect(f.calls).toEqual(['effect-0']);
  });
});

it('requires a bound proof of non-execution, never an empty lookup, stale receipt or timeout', async () => {
  const f = await setup(6,3,100);
  vi.spyOn(f.target,'invoke').mockImplementationOnce(() => { throw Error('timeout'); });
  const id = await f.approve();
  await f.execute(id);
  const [a] = await f.ledger.listPendingAttempts(resourceScope);
  for (const state of [{ status: 'ABSENT' }, { status: 'UNKNOWN' },
    { status: 'APPLIED', targetDigest: 'wrong', evidenceDigest: 'e' }] as const) {
    f.drift.set(a.effectId, state);
    expect((await f.gateway.reconcileScope(resourceScope)).pending).toBe(1);
    expect((await f.ledger.getReservation(a.reservationId)).reserved).toBe(1);
  }
  f.drift.set(a.effectId, { status: 'PROVEN_NO_EFFECT', targetDigest: a.targetDigest, evidenceDigest: 'absence' });
  const result = await f.gateway.reconcileScope(resourceScope);
  expect(result.exceptions.at(-1)?.kind).toBe('RECONCILED_NO_EFFECT');
  expect((await f.ledger.getReservation(a.reservationId)).released).toBe(1);
  f.drift.clear();
  expect((await f.execute(id)).confirmed).toBe(6);
});

it.each(['V0','V1','V2','V3','V4','V5'] as const)('couples %s to gateway authority', async depth => {
  const tier = ['V0','V1'].includes(depth) ? 'T2' : depth === 'V2' ? 'T3-B' : 'T3-A';
  expect(maxAutomaticTierForDepth(depth)).toBe(tier);
  const f = await setup(4,3,50);
  const gateway = new ProtectedEffectGateway({ ...f.options, verifier: new IndependentVerifier({
    ...f.facts, verificationDepth: depth as VerificationDepth,
  }) });
  const run = gateway.executeGrant({ grantId: await f.approve(), batch: f.batch });
  if (tier === 'T2') await expect(run).rejects.toThrow('INSUFFICIENT_DEPTH');
  else expect((await run).confirmed).toBe(4);
});

it('captures full outbound envelopes by value and never colors unobserved dimensions green', () => {
  const sink = new DigitalTwinSinkhole();
  const original = item(1);
  sink.invoke(original);
  original.payload.body.value = 9;
  sink.captured.length = 0;
  expect(sink.captured).toEqual([item(1)]);
  const diff = compareSixDimensions({ output: 0, state: 1, egress: [], authority: false, resourceCost: 1 },
    { output: 0, state: 2, egress: sink.captured, authority: true, timing: 5 }, ['authority','timing']);
  expect(diff).toEqual({ output: 'matched', state: 'changed', egress: 'changed', authority: 'anomalous',
    resourceCost: 'unknown', timing: 'unknown' });
  expect(Object.values(compareSixDimensions({}, {}))).toEqual(dimensions.map(() => 'unknown'));
});

it('enforces resource-owner invariants separately from independent holdout completeness', () => {
  const { facts, batch } = population();
  const verifier = new IndependentVerifier({ ...facts, invariant: r => r.targetId !== item(0).targetId });
  expect(verifier.verify(batch).violations).toContainEqual({ category: 'owner_invariant', count: 1 });
  const altered = new IndependentVerifier({ ...facts, holdout: [...facts.holdout, item(200)] });
  expect(altered.verify(batch).violations).toEqual([{ category: 'holdout_missing', count: 1 }]);
  expect(new IndependentVerifier({ ...facts, anomalous: ['authority'] }).verify(batch).passed).toBe(false);
});

const key = Buffer.alloc(32, 1);
const blind = {
  intent: 'Apply the bounded correction',
  contract: { resourceScope, invariants: [{ dimension: 'authority' as const, expected: 'matched' as const }],
    prohibitedActions: ['infra.apply' as const] },
  baselineSummary: { baselineDigest: digest('v1'), expectedCount: 6, ambiguityFlags: [], edgeCases: ['limit'] },
};
it('rejects candidate data during stage one at the type boundary and recursively at runtime', () => {
  const contaminated = { ...blind, candidateCode: 'source' };
  // @ts-expect-error A candidate-bearing object cannot be used for the first stage.
  expect(() => freezeBlindExpectation(contaminated, key)).toThrow();
  for (const name of ['items', 'code', 'candidate']) {
    const input = { ...blind, baselineSummary: { ...blind.baselineSummary, [name]: [] } };
    expect(() => freezeBlindExpectation(input, key)).toThrow();
  }
});

it('audits only against the frozen stage-one digest, immutable requirements, and signed baseline', () => {
  const spec = freezeBlindExpectation(blind, key);
  const { facts, batch } = population();
  const diff = compareSixDimensions({ authority: false }, { authority: false });
  const audit = (c: EffectBatch, d = diff) => auditAgainstFrozenSpec(spec, spec.specDigest, c, d, key);
  const verifier = new IndependentVerifier({ ...facts, blindAudit: audit });
  expect(verifier.verify(batch)).toMatchObject({ passed: true, cleanRoomPassed: true });
  expect(Object.isFrozen(spec.invariants[0])).toBe(true);
  expect(audit(batch, { ...diff, authority: 'unknown' }).passed).toBe(false);
  expect(audit({ ...batch, items: batch.items.slice(1) }).passed).toBe(false);
  const other = { ...spec, expectedCount: 1 };
  expect(() => auditAgainstFrozenSpec(other, spec.specDigest, batch, diff, key)).toThrow('BLIND_SPEC_MISMATCH');
  expect(() => auditAgainstFrozenSpec(spec, 'other', batch, diff, key)).toThrow('BLIND_SPEC_MISMATCH');
  expect(() => auditAgainstFrozenSpec(spec, spec.specDigest, batch, diff, Buffer.alloc(32))).toThrow('BLIND_SPEC_MISMATCH');
});

it('plans disjoint, purpose-specific slices with independent count and weight limits', () => {
  const { facts } = population(10);
  const slices = planMicroCanarySlices(facts.observations, { maxCount: 2, maxImpact: 10 });
  expect(slices.map(s => s.purpose)).toEqual(['channel_probe','stratified_representative','extreme_risk']);
  expect(slices.map(s => s.items.length)).toEqual([1,2,1]);
  expect(slices[2].impact).toBe(10);
  expect(new Set(slices[1].items.map(i => i.groupId)).size).toBe(2);
  expect(new Set(slices.flatMap(s => s.items.map(i => i.effectId))).size).toBe(4);
  for (const s of slices) expect(s.impact).toBeLessThanOrEqual(10);
  expect(() => planMicroCanarySlices(facts.observations, { maxCount: 2, maxImpact: NaN })).toThrow();
});

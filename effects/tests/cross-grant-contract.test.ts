import { createHmac, randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { digest, fingerprints } from '../src/index.js';
import { renderReceiptCard } from '../../verification/src/index.js';
import { fixture, population, resourceScope } from './fixtures.js';

it('conserves the two-unit ceiling across exact grants and sends each effect once', async () => {
  const f = await fixture(population(2, 3, 5));
  try {
    const reserve = vi.spyOn(f.ledger, 'reserveAndAcquireEpoch');
    const sends = vi.spyOn(f.target, 'invoke');
    f.drift.set('effect-1', { status: 'UNKNOWN' });
    const first = await f.approve();
    const grant = await f.ledger.getGrant(first);
    expect(grant.grantedBudget).toBe(2);
    expect(await f.execute(first)).toMatchObject({ expected: 2, confirmed: 1, pending: 0, settled: true,
      exceptions: [{ effectId: 'effect-1', kind: 'SKIPPED', reasonCode: 'REALITY_DRIFT' }] });
    expect(f.calls).toEqual(['effect-0']);
    expect(await f.ledger.getReservation(reserve.mock.calls[0][0].reservationId))
      .toMatchObject({ requestedBudget: 2, released: 1, consumed: 1, free: 0 });

    f.drift.clear();
    const second = await f.approve();
    expect(second).not.toBe(first);
    expect(await f.ledger.getGrant(second)).toMatchObject({
      grantedBudget: 2, authorizedTargetsDigest: grant.authorizedTargetsDigest, changeDigest: grant.changeDigest,
    });
    const receipt = await f.execute(second);
    expect(receipt).toMatchObject({ expected: 2, confirmed: 1, pending: 0, settled: true,
      exceptions: [{ effectId: 'effect-0', kind: 'SKIPPED', reasonCode: 'ALREADY_APPLIED' }] });
    const signed = await f.ledger.listReceipts(resourceScope);
    const evidenceDigest = digest(signed.map(r => r.signature).sort());
    expect(receipt.coverage).toEqual({ ...fingerprints(f.batch), expected: 2, confirmedHere: 1, verifiedPrior: 1,
      pending: 0, remainder: 0, uncovered: 0, complete: true, evidenceDigest, checkpointDigest: receipt.checkpointDigest,
      signature: expect.stringMatching(/^[a-f0-9]{64}$/) });
    for (const { signature, ...data } of [receipt.coverage!, receipt])
      expect(signature).toBe(createHmac('sha256', f.key).update(JSON.stringify(data)).digest('hex'));
    expect(receipt.signedReceipts.count).toBe(1);
    expect(renderReceiptCard(receipt)).toContain('完整覆盖');
    expect(renderReceiptCard(receipt)).toContain('覆盖摘要 ' + evidenceDigest);
    expect(renderReceiptCard(receipt)).toContain('覆盖签名 ' + receipt.coverage!.signature);
    expect(reserve.mock.calls.map(([r]) => [r.grantId, r.requestedBudget])).toEqual([[first, 2], [second, 1]]);
    expect(await f.ledger.getReservation(reserve.mock.calls[1][0].reservationId))
      .toMatchObject({ requestedBudget: 1, consumed: 1, released: 0, free: 0 });
    expect(await f.execute(second)).toMatchObject({ settled: true, confirmed: 1 });
    expect(await f.gateway.reconcileScope(resourceScope, second, f.batch)).toEqual(receipt);
    const targets = f.batch.items.map(item => ({ effectId: item.effectId, targetDigest: digest(item) }));
    const requirement = { ...fingerprints(f.batch), targets };
    expect((await f.ledger.buildAggregateReceipt(resourceScope, second, requirement)).coverage)
      .toMatchObject({ complete: false, verifiedPrior: 0, uncovered: 1 });
    await expect(f.ledger.buildAggregateReceipt(resourceScope, second, { ...requirement, changeDigest: digest('other') }))
      .rejects.toThrow('FROZEN_CHANGE_MISMATCH');
    for (const targets of [[], [requirement.targets[0], requirement.targets[0]]])
      await expect(f.ledger.buildAggregateReceipt(resourceScope, second, { ...requirement, targets }))
        .rejects.toThrow('INVALID_COVERAGE');
    targets[0].targetDigest = digest('other');
    expect((await f.ledger.buildAggregateReceipt(resourceScope, second, {
      ...requirement, liveVerifiedPriorEffectIds: ['effect-0'],
    })).coverage).toMatchObject({ complete: false, verifiedPrior: 0, uncovered: 1 });
    f.applied.delete('effect-0');
    for (const result of [await f.execute(second), await f.gateway.reconcileScope(resourceScope, second, f.batch)])
      expect(result.coverage).toMatchObject({ complete: false, verifiedPrior: 0, uncovered: 1 });
    expect(reserve).toHaveBeenCalledTimes(2);
    expect(sends.mock.calls.map(([item]) => item.effectId)).toEqual(['effect-0', 'effect-1']);
    expect(f.calls).toEqual(['effect-0', 'effect-1']);
    expect(await f.ledger.buildAggregateReceipt(resourceScope)).toMatchObject({
      expected: 2, confirmed: 2, pending: 0, settled: true,
    });
    await expect(f.ledger.reserveAndAcquireEpoch({ grantId: await f.approve(), resourceScope,
      reservationId: randomUUID(), requestedBudget: 1 })).rejects.toThrow('BUDGET_EXCEEDED');
  } finally { await f.dispose(); }
});

it('never treats a preference change or rolled-back history as proof', async () => {
  const f = await fixture(population(2, 3, 5));
  try {
    f.drift.set('effect-1', { status: 'PREFERENCE_CHANGED' });
    expect((await f.execute()).coverage).toMatchObject({ complete: false, uncovered: 1 });
    f.drift.clear();
    f.applied.clear();
    expect(await f.execute()).toMatchObject({
      settled: true, exceptions: [{ kind: 'SKIPPED', reasonCode: 'REALITY_DRIFT' }],
      coverage: { confirmedHere: 1, verifiedPrior: 0, uncovered: 1, complete: false },
    });
    expect(f.calls).toEqual(['effect-0', 'effect-1']);
  } finally { await f.dispose(); }
});

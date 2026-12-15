import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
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
    expect(reserve.mock.calls.map(([r]) => [r.grantId, r.requestedBudget])).toEqual([[first, 2], [second, 1]]);
    expect(await f.ledger.getReservation(reserve.mock.calls[1][0].reservationId))
      .toMatchObject({ requestedBudget: 1, consumed: 1, released: 0, free: 0 });
    expect(await f.execute(second)).toMatchObject({ settled: true, confirmed: 1 });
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

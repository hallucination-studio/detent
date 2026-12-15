import { describe, expect, it } from 'vitest';
import { EffectClearinghouse } from '../../clearinghouse/src/index.js';
import { ProtectedEffectGateway } from '../../effects/src/index.js';
import { resourceScope } from '../../effects/tests/fixtures.js';
import { renderReceiptCard } from '../src/index.js';
import { setup } from './setup.js';

describe('seven end-to-end fault injections', () => {
  it('4 · a lost response survives a real database reopen and blocks replays up to independent settlement', async () => {
    const f = await setup();
    const grantId = await f.approve();
    f.lose.add('effect-0');
    const first = await f.execute(grantId);
    expect(first).toMatchObject({ confirmed: 278, pending: 1, settled: false, exceptions: [{ kind: 'UNCERTAIN' }] });
    const [pending] = await f.ledger.listPendingAttempts(resourceScope);
    expect(pending.state).toBe('MAY_HAVE_APPLIED');
    expect((await f.ledger.getReservation(pending.reservationId)).reserved).toBe(1);
    await f.ledger.close();
    const fresh = new EffectClearinghouse(f.testDb.createClient(), f.key, { ownsClient: true });
    const newGateway = new ProtectedEffectGateway({ ...f.options, clearinghouse: fresh });
    try {
      await expect(newGateway.executeGrant({ grantId, batch: f.batch })).rejects.toThrow('PENDING_RECONCILE');
      const result = await newGateway.reconcileScope(resourceScope);
      expect(result).toMatchObject({ confirmed: 279, pending: 0, settled: true, sequence: 2,
        checkpointSignature: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(result.exceptions.at(-1)).toMatchObject({ kind: 'RECONCILED_CONFIRMED', attemptId: pending.attemptId });
      await newGateway.executeGrant({ grantId, batch: f.batch });
      expect(f.calls).toHaveLength(279);
      expect(new Set(f.calls).size).toBe(279);
      expect(renderReceiptCard(result)).toContain('RECONCILED_CONFIRMED');
    } finally { await fresh.close(); }
  }, 300_000);
});

import { describe, expect, it } from 'vitest';
import { EffectClearinghouse } from '../../clearinghouse/src/index.js';
import { ProtectedEffectGateway } from '../../effects/src/index.js';
import { IndependentVerifier } from '../src/index.js';
import { setup } from './setup.js';

describe('seven end-to-end fault injections', () => {
  it('5 · two approved tasks on separate connections contend for one ceiling despite reversed input order', async () => {
    const f = await setup();
    const second = new EffectClearinghouse(f.testDb.createClient(), f.key, { ownsClient: true });
    try {
      const batch = { ...f.batch, issueRef: '#2', items: f.batch.items.toReversed() };
      const other = new ProtectedEffectGateway({ ...f.options, clearinghouse: second,
        verifier: new IndependentVerifier({ ...f.facts, issueRef: '#2' }) });
      const id = await f.approve();
      const grantId = await f.approve(batch, second);
      expect((await second.getGrant(id)).authorizedTargetsDigest).toBe((await second.getGrant(grantId)).authorizedTargetsDigest);
      const results = await Promise.allSettled([f.execute(id), other.executeGrant({ batch, grantId })]);
      const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof f.execute>>> => r.status === 'fulfilled');
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(fulfilled[0].value).toMatchObject({ confirmed: 279 });
      expect(rejected).toHaveLength(1);
      expect((rejected[0].reason as Error).message).toMatch(/^(?:BUDGET_EXCEEDED|PENDING_RECONCILE)$/);
      expect(await second.listReceipts()).toHaveLength(279);
      expect(f.calls).toHaveLength(279);
      expect(new Set(f.calls).size).toBe(279);
    } finally { await second.close(); }
  }, 300_000);
});

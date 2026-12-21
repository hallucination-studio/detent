import { expect, it } from 'vitest';
import { EffectClearinghouse } from '../src/index.js';
import { grant, key, setup } from './fixture.js';

it('50 concurrent grants/reservations against one authorized target set never exceed the budget ceiling', async ctx => {
  const { db, reserve } = await setup(ctx, true);
  const stores = [1, 2].map(() => new EffectClearinghouse(db.createClient({ connectionLimit: 6, queueLimit: 50 }), key));
  const results = await Promise.allSettled(Array.from({ length: 50 }, async (_, i) => {
    const store = stores[i % 2];
    const grantId = 'grant-' + i;
    await store.issueGrant({ ...grant, grantId });
    return reserve(1, store, grantId);
  }));
  const epochs = [];
  for (const result of results) {
    if (result.status === 'fulfilled') epochs.push(result.value.fencingEpoch);
    else expect(result.reason).toMatchObject({ message: 'BUDGET_EXCEEDED' });
  }
  expect(epochs.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  const [row] = await db.client.query('SELECT SUM(requested_budget - released) AS used FROM budget_reservations');
  expect(Number(row.used)).toBe(grant.grantedBudget);
});

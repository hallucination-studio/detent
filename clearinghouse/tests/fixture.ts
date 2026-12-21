import type { TestContext } from 'vitest';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { CLEARINGHOUSE_MIGRATIONS_DIR, EffectClearinghouse, type Outcome } from '../src/index.js';

export const resourceScope = 's';
export const grant = {
  grantId: 'g', resourceScope, issueRef: '#1', changeDigest: 'a', authorizedTargetsDigest: 'b',
  grantedBudget: 4, expiresAt: '2099-01-01T00:00:00Z', approverId: 'actor',
};
export const key = Buffer.alloc(32, 1);
export async function setup({ onTestFinished }: TestContext, isolated = false) {
  let id = 0;
  const db = await createTestDatabase([{ domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR }], { isolated });
  const ledger = new EffectClearinghouse(db.client, key);
  const other = new EffectClearinghouse(db.createClient(), key, { ownsClient: true });
  onTestFinished(async () => {
    try {
      await ledger.close();
      await other.close();
    } finally { await db.close(); }
  });
  await ledger.issueGrant(grant);

  async function reserve(requestedBudget = 1, via = ledger, grantId = 'g') {
    const r = { reservationId: String(++id), resourceScope, grantId };
    const fencingEpoch = await via.reserveAndAcquireEpoch({ ...r, requestedBudget });
    return { ...r, fencingEpoch };
  }

  async function prepare(r: Awaited<ReturnType<typeof reserve>>, totalCount = 1) {
    const attemptId = String(++id);
    await ledger.prepareAttempt({ ...r, effectId: 'stable', targetDigest: 'private', attemptId, totalCount });
    return attemptId;
  }

  async function send(n = 1) {
    const r = await reserve(n);
    const attemptId = await prepare(r, n);
    await ledger.markMayHaveApplied(attemptId, r.fencingEpoch);
    return { ...r, attemptId };
  }

  function settle(attemptId: string, outcome: Outcome = 'CONFIRMED', appliedCount = 1, totalCount = 1) {
    return ledger.settleAttempt({ attemptId, outcome, appliedCount, totalCount,
      evidenceDigest: 'proof', evidenceSummary: 'observed' });
  }

  return { db, ledger, other, reserve, prepare, send, settle };
}

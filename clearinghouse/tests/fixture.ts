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
  const bindings = new Map<string, { reservationId: string; resourceScope: string; grantId: string }>();
  const db = await createTestDatabase([{ domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR }], { isolated });
  const ledger = new EffectClearinghouse(db.client, key);
  const other = new EffectClearinghouse(db.peer, key);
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
    bindings.set(attemptId, { reservationId: r.reservationId, resourceScope: r.resourceScope, grantId: r.grantId });
    return attemptId;
  }

  async function send(n = 1) {
    const reservationId = String(++id);
    const attemptId = String(++id);
    const binding = { reservationId, resourceScope, grantId: 'g' };
    const fencingEpoch = await ledger.reserveAndAcquireEpoch({ ...binding, requestedBudget: n },
      { attemptId, effectId: 'stable', targetDigest: 'private' });
    bindings.set(attemptId, binding);
    await ledger.markMayHaveApplied(attemptId, fencingEpoch, binding);
    return { ...binding, fencingEpoch, attemptId };
  }

  function settle(attemptId: string, outcome: Outcome = 'CONFIRMED', appliedCount = 1, totalCount = 1) {
    return ledger.settleAttempt({ attemptId, outcome, appliedCount, totalCount,
      evidenceDigest: 'proof', evidenceSummary: 'observed' }, undefined, bindings.get(attemptId));
  }

  return { db, ledger, other, reserve, prepare, send, settle };
}

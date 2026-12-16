import { randomBytes } from 'node:crypto';
import { CLEARINGHOUSE_MIGRATIONS_DIR, EffectClearinghouse } from '../../clearinghouse/src/index.js';
import { EFFECTS_MIGRATIONS_DIR, ShrinkOnlyKillSwitch, type EffectBatch } from '../../effects/src/index.js';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { IndependentVerifier, type VerificationDepth } from '../../verification/src/index.js';

export async function withTestLedger<T>(run: (ledger: EffectClearinghouse, kill: ShrinkOnlyKillSwitch) => Promise<T>) {
  const db = await createTestDatabase([
    { domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR }, { domain: 'effects', dir: EFFECTS_MIGRATIONS_DIR },
  ], { isolated: true });
  try {
    return await run(new EffectClearinghouse(db.client, randomBytes(32)), new ShrinkOnlyKillSwitch(db.client, {}));
  } finally { await db.close(); }
}

// Freeze the owner's expected effects before the candidate is built. Include a negative control for mutation tests.
export function independent(expected: EffectBatch, verificationDepth: VerificationDepth) {
  const { issueRef, resourceScope, items } = expected;
  const denied = { ...items[0], targetId: 'excluded', effectId: 'excluded', recipientId: 'excluded' };
  return new IndependentVerifier({
    issueRef, resourceScope, total: items.length + 2, holdout: items, verificationDepth,
    baseline: { egress: [], authority: 0 }, observed: { authority: 0 },
    observations: [...items, denied].map((request, time) => ({
      request, time, weight: 1, before: 'baseline', after: 'change',
      violations: request === denied ? ['preference', 'prior'] : [],
    })),
  });
}

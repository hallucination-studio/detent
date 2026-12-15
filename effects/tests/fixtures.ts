import { CLEARINGHOUSE_MIGRATIONS_DIR, EffectClearinghouse } from '../../clearinghouse/src/index.js';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { IndependentVerifier, type OwnerObservation, type VerificationInputs } from '../../verification/src/index.js';
import { digest, EFFECTS_MIGRATIONS_DIR, EgressCapabilityProxy, fingerprints, ProtectedEffectGateway,
  ShrinkOnlyKillSwitch, validateExactApproval, type EffectBatch, type EffectEnvelope, type EffectExecutionAdapter,
  type ExecutionContext, type LiveRealityCheck, type LiveReference, type ResourceOwnerContract } from '../src/index.js';

export const resourceScope = 'sample';
const route = { host: 'api.test', path: '/v1/post', method: 'POST', schemaId: 'v1' } as const;
export const subject = (index: number) => ({
  targetId: 'private-target-' + index, effectId: 'effect-' + index,
  recipientId: 'private-recipient-' + index, groupId: 'segment-' + index % 3,
});
export const item = (i: number): Extract<EffectEnvelope, { family: 'external.invoke' }> => ({
  family: 'external.invoke', ...subject(i), payload: { ...route, body: { value: i } },
});
export const owner: ResourceOwnerContract = {
  resourceScope, owner: 'team', riskTier: 'T3-B', dataClassification: 'internal',
  destinationMaxClassification: 'internal', authoritySensitiveKeys: ['tenant_isolation_enabled'],
  invariants: ['binding'], baseline: 'v1', recovery: 'stop', indirectEffects: [], unknowns: [],
  families: {
    'external.invoke': { routes: [{ ...route, fields: { value: 'number' } }], maxTotalInvocations: 500 },
  },
};
export const now = Date.parse('2030-01-01T00:00:00Z');
export const approver = { id: 'owner', independent: true, isBot: false };
export function approval(batch: EffectBatch) {
  return { tier: 'T3-B' as const, approvers: [approver], expiresAt: '2099-01-01T00:00:00Z', ...fingerprints(batch) };
}

export function population(count = 6, excluded = 3, total = 100) {
  const observations: OwnerObservation[] = [];
  for (let i = 0; i < count + excluded; ++i) {
    const violations: OwnerObservation['violations'] = [];
    const n = i - count;
    if (n >= 0) {
      if (excluded === 221) {
        // 195 single, 23 double and three triple exclusions.
        if (n < 180) violations.push('prior');
        if (n < 15 || (n >= 180 && n < 205)) violations.push('preference');
        if (n < 3 || (n >= 15 && n < 26) || n >= 205) violations.push('group');
      } else violations.push((['prior','preference','group'] as const)[n % 3]);
    }
    observations.push({ request: item(i), time: i, weight: i === 3 ? 50 : i + 1,
      before: '原状态 | ' + i, after: '已生效', violations });
  }
  const holdout = Array.from({ length: count }, (_,i) => item(i));
  const batch: EffectBatch = { issueRef: '#1', resourceScope, items: structuredClone(holdout) };
  const facts: VerificationInputs = { issueRef: batch.issueRef, resourceScope, observations, total,
    holdout, verificationDepth: 'V3', baseline: { egress: [], authority: 0 }, observed: { authority: 0 } };
  return { batch, facts };
}

export async function fixture(base = population(), maxTotalInvocations = 500,
  extraMigrations: { domain: string; dir: string }[] = []) {
  const { batch, facts } = base;
  const key = Buffer.alloc(32, 7);
  const testDb = await createTestDatabase([
    { domain: 'effects', dir: EFFECTS_MIGRATIONS_DIR },
    { domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR },
    ...extraMigrations,
  ]);
  const ledger = new EffectClearinghouse(testDb.client, key);
  const killSwitch = new ShrinkOnlyKillSwitch(testDb.client, { sample: ['pause_consumer'] });
  const contract = structuredClone(owner);
  const rules = contract.families['external.invoke']!;
  rules.maxTotalInvocations = maxTotalInvocations;
  const applied = new Map<string, string>();
  const calls: string[] = [];
  const drift = new Map<string, LiveRealityCheck>();
  const lose = new Set<string>();
  const target: EffectExecutionAdapter = {
    queryLiveReality(ref: LiveReference): LiveRealityCheck {
      const changed = drift.get(ref.effectId);
      if (changed) return changed;
      const targetDigest = applied.get(ref.effectId);
      if (targetDigest) return { status: 'APPLIED', targetDigest, evidenceDigest: digest(ref) };
      return { status: 'ABSENT' };
    },
    async invoke(request: EffectEnvelope, ctx: ExecutionContext) {
      await killSwitch.assertNotHeld(ctx.resourceScope, ctx.protectionEpoch);
      if (ctx.idempotencyKey !== request.effectId || applied.has(ctx.idempotencyKey)) throw Error('DUPLICATE');
      calls.push(request.effectId);
      applied.set(ctx.idempotencyKey, digest(request));
      if (lose.has(request.effectId)) throw Error('NETWORK_RECEIPT_LOST');
    },
  };
  const proxy = new EgressCapabilityProxy(testDb.client, rules, batch, fingerprints(batch).authorizedTargetsDigest, target);
  const verifier = new IndependentVerifier(facts);
  const options = { clearinghouse: ledger, adapter: proxy, verifier, contract, killSwitch,
    issueAudienceMaxClassification: 'internal' as const };
  const gateway = new ProtectedEffectGateway(options);
  async function approve(input = batch, store = ledger) {
    const grant = validateExactApproval(approval(input), input);
    await store.issueGrant(grant);
    return grant.grantId;
  }
  async function execute(grantId?: string, input = batch) {
    return gateway.executeGrant({ grantId: grantId ?? await approve(input), batch: input });
  }
  return { batch, facts, ledger, drift, target, proxy, applied, lose, calls, verifier, gateway, approve, execute,
    options, contract, testDb, key, killSwitch, rules,
    async dispose() {
      try {
        await proxy.close();
        await killSwitch.close();
        await ledger.close();
      } finally { await testDb.close(); }
    } };
}

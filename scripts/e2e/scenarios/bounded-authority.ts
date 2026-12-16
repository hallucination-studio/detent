import assert from 'node:assert/strict';
import { deriveExplorationGrant, detectAuthorityDelta, digest, evaluateStandingAdmission, ProtectedEffectGateway,
  type BoundedExplorationGrant, type EffectBatch, type EffectExecutionAdapter, type ResourceOwnerContract,
  type StandingEvidence, type StandingGrantRule } from '../../../effects/src/index.js';
import { check } from '../evidence.js';
import { independent, withTestLedger } from '../fixtures.js';

const key = 'sample_rate';
function pointer(resourceScope: string, value: number, expand = false): EffectBatch {
  return { issueRef: 'e2e', resourceScope, items: [{
    family: 'pointer.switch', effectId: digest([resourceScope, value, expand]), targetId: key,
    groupId: 'fixture', recipientId: resourceScope, ...(expand ? { authorityChanges: ['expand_privilege'] } : {}),
    payload: { key, expectedCurrentVersion: '1', targetVersion: String(value), recoveryAnchor: '1',
      stepPercent: 5, ttlSeconds: 60 },
  }] };
}

function owner(resourceScope: string): ResourceOwnerContract {
  return { resourceScope, owner: 'e2e', dataClassification: 'internal', destinationMaxClassification: 'internal',
    riskTier: 'T3-A', authoritySensitiveKeys: [], invariants: ['CAS'], baseline: '1', recovery: '1',
    indirectEffects: [], unknowns: [], families: { 'pointer.switch': { keys: [key], currentVersion: '1',
      maxStepPercent: 5, maxTtlSeconds: 60, recoveryAnchor: '1' } } };
}

export function boundedAuthority() {
  return withTestLedger(async (clearinghouse, killSwitch) => {
    const applied = new Map<string, string>();
    let sends = 0;
    const adapter: EffectExecutionAdapter = {
      queryLiveReality(ref) {
        const targetDigest = applied.get(ref.effectId);
        return targetDigest ? { status: 'APPLIED', targetDigest, evidenceDigest: digest(ref) } : { status: 'ABSENT' };
      },
      invoke(item) {
        sends++;
        applied.set(item.effectId, digest(item));
      },
    };
    const options = { clearinghouse, killSwitch, adapter, issueAudienceMaxClassification: 'internal' as const };
    const scope = 'e2e/standing', contract = owner(scope);
    const start = Date.now();
    const rule: StandingGrantRule = { ruleId: 'standing', resourceScope: scope, revoked: false,
      issuedAt: new Date(start).toISOString(), expiresAt: new Date(start + 86_400_000).toISOString(),
      maxPerHour: 2, maxPerDay: 4, maxUnfinishedObservations: 2, maxCumulativeImpact: 10 };

    // All receipts in this fresh scope are inside both rolling windows and still under observation.
    // This fixture measures impact in applied units.
    async function evidence(batch: EffectBatch): Promise<StandingEvidence> {
      const receipts = (await clearinghouse.listReceipts(scope)).filter(r => r.outcome === 'CONFIRMED');
      check(Date.now() - start < 300_000, 'OBSERVATION_WINDOW_EXPIRED');
      const count = new Set(receipts.map(r => r.grantId)).size;
      const item = batch.items[0];
      check(item.family === 'pointer.switch', 'INVALID_FIXTURE');
      return { sourceProven: true, buildProven: true, deltaAuthority: detectAuthorityDelta(item, contract).deltaAuthority,
        infoFlowOk: true, unknownExternalDependencies: 0, targetCapAndKillSwitchActive: true, verificationDepth: 'V3',
        hasPendingReconcile: await clearinghouse.hasPendingReconcile(scope), hourlyCount: count, dailyCount: count,
        unfinishedObservations: count, cumulativeImpact: receipts.reduce((n, r) => n + r.appliedCount, 0),
        requestedImpact: batch.items.length };
    }
    const batch = pointer(scope, 2);
    const initial = await evidence(batch);
    const admission = evaluateStandingAdmission(rule, initial, batch);
    check(admission.admitted, 'STANDING_ADMISSION_FAILED');
    await clearinghouse.issueGrant(admission.grant);
    const request = { batch, grantId: admission.grant.grantId };
    const standing = { ...options, contract, standing: () => ({ rule, evidence: initial }) };
    const v2 = new ProtectedEffectGateway({ ...standing, verifier: independent(pointer(scope, 2), 'V2') });
    await assert.rejects(v2.executeGrant(request), { message: 'INSUFFICIENT_DEPTH' });
    check(sends === 0, 'UNAUTHORIZED_SEND');
    const v3 = new ProtectedEffectGateway({ ...standing, verifier: independent(pointer(scope, 2), 'V3') });
    const receipt = await v3.executeGrant(request);
    check(receipt.confirmed === 1 && receipt.settled && receipt.coverage?.complete, 'STANDING_NOT_SETTLED');

    const next = pointer(scope, 3);
    const usage = await evidence(next);
    const second = evaluateStandingAdmission(rule, usage, next);
    check(second.admitted, 'STANDING_ADMISSION_FAILED');
    await clearinghouse.issueGrant(second.grant);
    const limits = { maxPerHour: 'HOURLY_LIMIT', maxPerDay: 'DAILY_LIMIT',
      maxUnfinishedObservations: 'OBSERVATION_LIMIT', maxCumulativeImpact: 'IMPACT_LIMIT' };
    for (const [budget, reason] of Object.entries(limits)) {
      const current = { rule: { ...rule, [budget]: 1 }, evidence: await evidence(next) };
      const gate = new ProtectedEffectGateway({ ...options, contract, verifier: independent(pointer(scope, 3), 'V3'),
        standing: () => current });
      await assert.rejects(gate.executeGrant({ grantId: second.grant.grantId, batch: next }), { message: reason });
    }
    const expansion = pointer(scope, 3, true);
    const denied = evaluateStandingAdmission(rule, await evidence(expansion), expansion);
    check(!denied.admitted && denied.reasons.includes('AUTHORITY_REVIEW'), 'AUTHORITY_NOT_REJECTED');
    // Even a provider that missed the expansion cannot bypass the gateway's independent check.
    const forged = evaluateStandingAdmission(rule, usage, expansion);
    check(forged.admitted, 'INVALID_FIXTURE');
    await clearinghouse.issueGrant(forged.grant);
    const gate = new ProtectedEffectGateway({ ...options, contract, verifier: independent(pointer(scope, 3, true), 'V3'),
      standing: () => ({ rule, evidence: usage }) });
    await assert.rejects(gate.executeGrant({ grantId: forged.grant.grantId, batch: expansion }), { message: 'AUTHORITY_REVIEW' });

    const resourceScope = 'e2e/exploration';
    const exploration: BoundedExplorationGrant = {
      grantId: 'explore', resourceScope, startedAt: new Date().toISOString(), ranges: { [key]: { min: 1, max: 3 } },
      maxChanges: 2, maxCostIncreasePercent: 10, maxDurationMinutes: 5, metrics: { latency: { ceiling: 100 } },
      stopOnMetricUnavailable: true, stopOnScopeChange: true,
    };
    const observation = { changes: 0, metrics: { latency: 50 }, costIncreasePercent: 1 };
    const candidate = pointer(resourceScope, 3);
    const grant = deriveExplorationGrant(exploration, candidate, observation);
    await clearinghouse.issueGrant(grant);
    const explore = { ...options, contract: owner(resourceScope), verifier: independent(pointer(resourceScope, 3), 'V3') };
    const attempt = { grantId: grant.grantId, batch: candidate };
    assert.throws(() => deriveExplorationGrant(exploration, pointer(resourceScope, 4), observation),
      { message: 'PARAMETER_OUT_OF_RANGE' });
    for (const [change, message] of [[{ metrics: { latency: 101 } }, 'METRIC_INVARIANT'],
      [{ scopeChanged: true }, 'SCOPE_CHANGED']] as const) {
      const gateway = new ProtectedEffectGateway({ ...explore,
        exploration: () => ({ rule: exploration, observation: { ...observation, ...change } }) });
      await assert.rejects(gateway.executeGrant(attempt), { message });
    }
    assert.equal(sends, 1);
    const gateway = new ProtectedEffectGateway({ ...explore, exploration: () => ({ rule: exploration, observation }) });
    const settled = await gateway.executeGrant(attempt);
    check(settled.settled && settled.confirmed === 1 && settled.coverage?.complete, 'EXPLORATION_NOT_SETTLED');
    assert.equal(sends, 2);
    return { sends, rejectedSends: 0, standing: receipt.confirmed, exploration: settled.confirmed,
      hourly: usage.hourlyCount, daily: usage.dailyCount, unfinished: usage.unfinishedObservations,
      impact: usage.cumulativeImpact, budgetsRejected: Object.keys(limits).length };
  });
}

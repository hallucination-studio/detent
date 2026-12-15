import { randomUUID } from 'node:crypto';
import { isAmbiguousCommit } from '../../storage/src/index.js';
import type { CoverageRequirement, EffectClearinghouse, Grant, Receipt } from '../../clearinghouse/src/index.js';
import { maxAutomaticTierForDepth, type VerificationDepth } from '../../verification/src/sinkhole.js';
import { detectAuthorityDelta, enforceInfoFlow, resourceOwnerSchema, validateFamily,
  type Classification, type ResourceOwnerContract } from './contracts.js';
import { EgressCapabilityProxy } from './families/external-invoke.js';
import { digest, fingerprints } from './families/fingerprints.js';
import { batchSchema, type EffectBatch, type EffectEnvelope, type EffectExecutionAdapter,
  type LiveRealityCheck, type LiveReference } from './families/types.js';
import { deriveExplorationGrant, evaluateStandingAdmission, type BoundedExplorationGrant,
  type ExplorationStep, type StandingEvidence, type StandingGrantRule } from './authorization.js';
import type { ShrinkOnlyKillSwitch } from './kill-switch.js';

export interface GatewayOptions {
  contract: ResourceOwnerContract;
  issueAudienceMaxClassification: Classification;
  clearinghouse: EffectClearinghouse;
  killSwitch: ShrinkOnlyKillSwitch;
  adapter: EffectExecutionAdapter;
  egress?: EgressCapabilityProxy;
  verifier: { verify(input: unknown): {
    passed: boolean; cleanRoomPassed: boolean; verificationDepth: VerificationDepth; verifierMutationScore: string;
    changeDigest: string; authorizedTargetsDigest: string;
  } };
  hasSeparateGrant?: (family: 'data.patch' | 'external.invoke', item: EffectEnvelope) => boolean;
  // Protected providers, never fields on the candidate.
  standing?: (ruleId: string, batch: EffectBatch) => { rule: StandingGrantRule; evidence: StandingEvidence };
  exploration?: (grantId: string) => {
    rule: BoundedExplorationGrant;
    observation: Omit<ExplorationStep, 'parameters' | 'resourceScope'>;
  };
}

function proven(reality: LiveRealityCheck, ref: LiveReference):
  reality is Extract<LiveRealityCheck, { evidenceDigest: string }> {
  return (reality.status === 'APPLIED' || reality.status === 'PROVEN_NO_EFFECT') &&
    reality.targetDigest === ref.targetDigest && !!reality.evidenceDigest;
}

export class ProtectedEffectGateway {
  readonly #contract: ResourceOwnerContract;
  constructor(private readonly options: GatewayOptions) {
    this.#contract = resourceOwnerSchema.parse(options.contract);
  }

  #adapter(item: EffectEnvelope) {
    if (item.family !== 'external.invoke') return this.options.adapter;
    const proxy = this.options.egress ?? this.options.adapter;
    if (!(proxy instanceof EgressCapabilityProxy)) throw Error('EGRESS_PROXY_REQUIRED');
    return proxy;
  }

  #validate(grant: Grant, batch: EffectBatch) {
    const { verifier, issueAudienceMaxClassification, hasSeparateGrant } = this.options;
    const c = this.#contract;
    const hashes = fingerprints(batch);
    if (grant.issueRef !== batch.issueRef || grant.resourceScope !== batch.resourceScope ||
        c.resourceScope !== batch.resourceScope || grant.changeDigest !== hashes.changeDigest ||
        grant.authorizedTargetsDigest !== hashes.authorizedTargetsDigest) throw Error('FROZEN_CHANGE_MISMATCH');
    enforceInfoFlow({ ...c, issueAudienceMaxClassification });
    const report = verifier.verify(structuredClone(batch));
    if (!report.passed || report.verifierMutationScore !== '5/5' || report.changeDigest !== hashes.changeDigest ||
        report.authorizedTargetsDigest !== hashes.authorizedTargetsDigest) throw Error('VERIFICATION_REQUIRED');
    const ceiling = maxAutomaticTierForDepth(report.verificationDepth);
    if (ceiling === 'T2' || (ceiling !== 'T3-A' && grant.authorization === 'T3-A')) throw Error('INSUFFICIENT_DEPTH');
    if (new Set(batch.items.map(i => i.effectId)).size !== batch.items.length) throw Error('DUPLICATE_EFFECT');
    let needsReview = c.riskTier === 'T4';
    for (const item of batch.items) {
      const adapter = this.#adapter(item);
      if (item.family === 'artifact.publish' && item.payload.visibility === 'public')
        enforceInfoFlow({ ...c, destinationMaxClassification: 'public', issueAudienceMaxClassification });
      validateFamily(item, c, family => hasSeparateGrant?.(family, item) === true);
      if (item.family === 'external.invoke' && adapter instanceof EgressCapabilityProxy)
        adapter.assertBound(c.resourceScope, c.families['external.invoke']!, hashes.authorizedTargetsDigest);
      if (detectAuthorityDelta(item, c).deltaAuthority) needsReview = true;
    }
    if (needsReview && grant.authorization !== 'T4') throw Error('AUTHORITY_REVIEW');
    if (needsReview && !report.cleanRoomPassed) throw Error('BLIND_AUDIT_REQUIRED');
    if (grant.authorization === 'T3-A' && c.riskTier !== 'T3-A') throw Error('STANDING_DENIED');
    if (grant.authorization === 'T3-A') {
      const current = this.options.standing?.(grant.approverId, structuredClone(batch));
      if (!grant.singleUse || !current || current.rule.ruleId !== grant.approverId) throw Error('DERIVED_GRANT_DENIED');
      const admission = evaluateStandingAdmission(current.rule, current.evidence, batch);
      if (!admission.admitted) throw Error(admission.reasons.join(','));
    } else if (grant.authorization === 'B') {
      this.#checkExploration(grant, batch);
    } else if (grant.authorization !== 'T3-B' && grant.authorization !== 'T4') throw Error('APPROVAL_REQUIRED');
  }

  #checkExploration(grant: Grant, batch: EffectBatch) {
    const current = this.options.exploration?.(grant.approverId);
    if (!grant.singleUse || !current || current.rule.grantId !== grant.approverId) throw Error('DERIVED_GRANT_DENIED');
    deriveExplorationGrant(current.rule, batch, current.observation);
  }

  async #coverage(batch: EffectBatch, grantId: string | undefined, receipts: Receipt[]) {
    const prior = new Map(receipts.map(r => [r.effectId, r]));
    const liveVerifiedPriorEffectIds: string[] = [];
    const targets = batch.items.map(item => ({ effectId: item.effectId, targetDigest: digest(item) }));
    for (const [i, item] of batch.items.entries()) {
      const r = prior.get(item.effectId);
      if (grantId === undefined || !r || r.grantId === grantId ||
          (r.outcome !== 'CONFIRMED' && r.outcome !== 'CLOSED_WITH_REMAINDER')) continue;
      const ref = { resourceScope: batch.resourceScope, ...targets[i] };
      const adapter = this.#adapter(item);
      try {
        const live = await adapter.queryLiveReality({ ...ref });
        if (r.outcome === 'CONFIRMED' && r.targetDigest === ref.targetDigest &&
            live.status === 'APPLIED' && proven(live, ref)) liveVerifiedPriorEffectIds.push(item.effectId);
      } catch {
        // An unavailable observation cannot prove prior coverage.
        continue;
      }
    }
    return { ...fingerprints(batch), targets, liveVerifiedPriorEffectIds } satisfies CoverageRequirement;
  }

  async executeGrant({ grantId, batch: input }: { grantId: string; batch: EffectBatch }) {
    const { clearinghouse: ledger, killSwitch } = this.options;
    const batch = batchSchema.parse(input);
    const { resourceScope, items } = batch;
    const { grant, hasPendingReconcile, receipts, exceptions } = await ledger.readExecutionFacts(resourceScope, grantId);
    this.#validate(grant, batch);
    const protectionEpoch = await killSwitch.assertNotHeld(resourceScope);
    if (hasPendingReconcile) throw Error('PENDING_RECONCILE');
    const done = new Set(receipts
      .filter(r => r.grantId === grantId && (r.outcome === 'CONFIRMED' || r.outcome === 'CLOSED_WITH_REMAINDER'))
      .map(r => r.effectId));
    for (const e of exceptions)
      if (e.grantId === grantId && e.kind === 'SKIPPED') done.add(e.effectId);
    const pendingInGrant = items.filter(item => !done.has(item.effectId));
    const coverage = await this.#coverage(batch, grantId, receipts);
    if (!pendingInGrant.length) return await ledger.buildAggregateReceipt(resourceScope, grantId, coverage);
    const settledInScope = new Set(receipts
      .filter(r => r.outcome === 'CONFIRMED' || r.outcome === 'CLOSED_WITH_REMAINDER')
      .map(r => r.effectId));
    const alreadySettled = pendingInGrant.filter(item => settledInScope.has(item.effectId));
    const remaining = pendingInGrant.filter(item => !settledInScope.has(item.effectId));
    if (!remaining.length) throw Error('BUDGET_EXCEEDED');
    const reservationId = randomUUID();
    const fencingEpoch = await ledger.reserveAndAcquireEpoch({
      grantId, resourceScope, reservationId, requestedBudget: remaining.length,
    });
    let completed = false;
    try {
      for (const item of alreadySettled) {
        await ledger.recordException({
          grantId, attemptId: randomUUID(), effectId: item.effectId,
          targetDigest: digest(item), kind: 'SKIPPED', detail: '未发出',
          reasonCode: coverage.liveVerifiedPriorEffectIds.includes(item.effectId) ? 'ALREADY_APPLIED' : 'REALITY_DRIFT',
        });
      }
      const binding = { resourceScope, grantId, reservationId };
      for (let start = 0; start < remaining.length;) {
        ledger.assertAvailable();
        await killSwitch.assertNotHeld(resourceScope, protectionEpoch);
        // A later family may observe an earlier family's result. Preserve that boundary.
        const ready = [];
        const family = remaining[start].family;
        const end = Math.min(start + 16, remaining.length);
        for (; start < end && remaining[start].family === family; start++) {
          const item = remaining[start];
          const adapter = this.#adapter(item);
          const { effectId } = item;
          const ref = { resourceScope, effectId, targetDigest: digest(item) };
          const attemptId = randomUUID();
          const entry = { ...ref, grantId, attemptId };
          let live: LiveRealityCheck;
          try {
            live = await adapter.queryLiveReality({ ...ref });
          } catch {
            await ledger.recordException({ ...entry, kind: 'FAILED', reasonCode: 'REALITY_UNAVAILABLE', detail: '未发出' });
            continue;
          }
          if (live.status !== 'ABSENT' && !(live.status === 'PROVEN_NO_EFFECT' && proven(live, ref))) {
            const reasonCode = live.status === 'PREFERENCE_CHANGED' ? live.status :
              live.status === 'APPLIED' && proven(live, ref) ? 'ALREADY_APPLIED' : 'REALITY_DRIFT';
            await ledger.recordException({ ...entry, kind: 'SKIPPED', reasonCode, detail: '未发出' });
            continue;
          }
          ready.push({ item, adapter, ref, entry });
        }
        if (!ready.length) continue;
        const preparations = ready.map(({ entry }) => ({ ...entry, reservationId, fencingEpoch }));
        try {
          if (ready.length === 1) await ledger.prepareAttempt(preparations[0]);
          else await ledger.prepareAttempts(preparations);
        } catch (error) {
          const safeCodes = ['STALE_FENCING_EPOCH', 'GRANT_REVOKED', 'GRANT_EXPIRED', 'DUPLICATE_EFFECT'];
          const reasonCode = error instanceof Error && safeCodes.includes(error.message) ? error.message : 'PREPARE_REJECTED';
          await ledger.recordException({ ...ready[0].entry, kind: 'FAILED', reasonCode, detail: '未发出' });
          throw error;
        }
        let reached = 0;
        try {
          for (const { item, adapter, ref, entry } of ready) {
            reached++;
            const { attemptId, effectId } = entry;
            try {
              if (grant.authorization === 'B') this.#checkExploration(grant, batch);
              await killSwitch.assertNotHeld(resourceScope, protectionEpoch);
            } catch (error) {
              await ledger.markAborted(attemptId, 'PRE_SEND_REJECTED');
              throw error;
            }
            try {
              await ledger.markMayHaveApplied(attemptId, fencingEpoch, binding);
            } catch (error) {
              if (isAmbiguousCommit(error)) throw error;
              if (error instanceof Error &&
                  ['STALE_FENCING_EPOCH', 'GRANT_REVOKED', 'GRANT_EXPIRED'].includes(error.message) &&
                  (await ledger.getAttempt(attemptId))?.state === 'PREPARED') {
                await ledger.markAborted(attemptId, 'PRE_SEND_REJECTED');
              }
              throw error;
            }
            let observed: LiveRealityCheck;
            try {
              await adapter.invoke(item, { ...ref, idempotencyKey: effectId, fencingEpoch, protectionEpoch,
                authorizedTargetsDigest: grant.authorizedTargetsDigest });
              observed = await adapter.queryLiveReality({ ...ref });
            } catch {
              await ledger.recordException({ ...entry, kind: 'UNCERTAIN', reasonCode: 'RECEIPT_LOST', detail: '等待独立对账' });
              continue;
            }
            if (observed.status !== 'APPLIED' || !proven(observed, ref)) {
              await ledger.recordException({ ...entry, kind: 'UNCERTAIN', reasonCode: 'INCONCLUSIVE', detail: '等待独立对账' });
              continue;
            }
            await ledger.settleAttempt({ attemptId, outcome: 'CONFIRMED', appliedCount: 1, totalCount: 1,
              evidenceDigest: observed.evidenceDigest, evidenceSummary: 'APPLIED' }, undefined, binding);
          }
        } catch (error) {
          // The current send boundary may have committed. Only untouched siblings can be returned.
          const unreached = ready.slice(reached).map(({ entry }) => entry.attemptId);
          if (unreached.length) await ledger.releasePreparedAttempts(unreached, binding).catch(() => undefined);
          throw error;
        }
      }
      completed = true;
    } finally {
      try {
        await ledger.releaseReservation(reservationId);
      } catch (error) {
        // Preserve the original failure, especially an uncertain commit.
        if (completed) throw error;
      }
    }
    return await ledger.buildAggregateReceipt(resourceScope, grantId, coverage);
  }

  async reconcileScope(resourceScope: string, grantId?: string, batch?: EffectBatch) {
    const frozen = batch === undefined ? undefined : batchSchema.parse(batch);
    if (resourceScope !== this.#contract.resourceScope || (frozen && frozen.resourceScope !== resourceScope))
      throw Error('SCOPE_MISMATCH');
    const { clearinghouse: ledger, adapter, egress } = this.options;
    const settled = new Set<string>();
    for (const a of await ledger.listPendingAttempts(resourceScope)) {
      const { attemptId, effectId, targetDigest, totalCount } = a;
      const ref = { resourceScope, effectId, targetDigest };
      let reality: LiveRealityCheck;
      try {
        const target = egress?.covers(ref) ? egress : adapter;
        reality = await target.queryLiveReality(ref);
      } catch {
        reality = { status: 'UNKNOWN' };
      }
      // A temporarily empty lookup is not an authoritative negative proof.
      if (!proven(reality, a) || (a.state === 'PARTIAL' && reality.status !== 'APPLIED')) {
        await ledger.recordException({ ...a, kind: 'UNCERTAIN', reasonCode: 'INCONCLUSIVE', detail: '仍未结清' });
        continue;
      }
      const applied = reality.status === 'APPLIED';
      await ledger.settleAttempt({
        attemptId, totalCount, outcome: applied ? 'CONFIRMED' : 'PROVEN_NO_EFFECT',
        appliedCount: applied ? totalCount : 0, evidenceDigest: reality.evidenceDigest,
        evidenceSummary: reality.status,
      }, { kind: applied ? 'RECONCILED_CONFIRMED' : 'RECONCILED_NO_EFFECT',
        reasonCode: reality.status, detail: '目标侧独立对账' },
      { resourceScope, grantId: a.grantId, reservationId: a.reservationId });
      settled.add(a.reservationId);
    }
    // Check for outstanding attempts under the reservation lock, after all settlements.
    for (const reservationId of settled) await ledger.releaseReservation(reservationId, { onlyIfSettled: true });
    const coverage = frozen && await this.#coverage(frozen, grantId, await ledger.listReceipts(resourceScope));
    return await ledger.buildAggregateReceipt(resourceScope, grantId, coverage);
  }
}

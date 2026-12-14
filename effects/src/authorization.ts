import { randomUUID } from 'node:crypto';
import type { Grant } from '../../clearinghouse/src/index.js';
import type { VerificationDepth } from '../../verification/src/sinkhole.js';
import { fingerprints } from './families/fingerprints.js';
import type { EffectBatch } from './families/types.js';

export type RiskTier = 'T0' | 'T1' | 'T2' | 'T3-A' | 'T3-B' | 'T4' | 'P0';
type Approver = { id: string; isBot: boolean; independent: boolean };
export interface ExactApproval {
  tier: 'T3-B' | 'T4';
  approvers: Approver[];
  expiresAt: string;
  changeDigest: string;
  authorizedTargetsDigest: string;
}

function bind(batch: EffectBatch, approverId: string, expiresAt: string, authorization: string): Grant {
  return { grantId: randomUUID(), issueRef: batch.issueRef, resourceScope: batch.resourceScope,
    ...fingerprints(batch), grantedBudget: batch.items.length, approverId, expiresAt, authorization,
    singleUse: authorization === 'T3-A' || authorization === 'B' };
}

export function validateExactApproval(approval: ExactApproval, batch: EffectBatch, now = Date.now()): Grant {
  const { tier, expiresAt, approvers } = approval;
  const hashes = fingerprints(batch);
  if (hashes.changeDigest !== approval.changeDigest || hashes.authorizedTargetsDigest !== approval.authorizedTargetsDigest)
    throw Error('FROZEN_CHANGE_MISMATCH');
  if (!(Date.parse(expiresAt) > now)) throw Error('APPROVAL_EXPIRED');
  if (!['T3-B', 'T4'].includes(tier) || approvers.some(a => !a.id.trim() || a.isBot !== false || a.independent !== true))
    throw Error('INVALID_APPROVER');
  const actors = new Set(approvers.map(a => a.id.trim()));
  if (actors.size < (tier === 'T4' ? 2 : 1)) throw Error('INSUFFICIENT_APPROVALS');
  return bind(batch, JSON.stringify([...actors]), expiresAt, tier);
}

interface Range { min: number; max: number }
export interface BoundedExplorationGrant {
  grantId: string;
  resourceScope: string;
  startedAt: string;
  ranges: Record<string, Range>;
  maxChanges: number;
  maxCostIncreasePercent: number;
  maxDurationMinutes: number;
  metrics: Record<string, { floor?: number; ceiling?: number }>;
  stopOnMetricUnavailable: boolean;
  stopOnScopeChange: boolean;
}
export interface ExplorationStep {
  resourceScope: string;
  parameters: Record<string, number>;
  changes: number;
  costIncreasePercent: number;
  metrics: Record<string, number | undefined>;
  scopeChanged?: boolean;
}
const count = (x: number) => Number.isSafeInteger(x) && x >= 0;
const finite = Number.isFinite;

export function evaluateExplorationStep(rule: BoundedExplorationGrant, step: ExplorationStep, now = Date.now()) {
  const reasons: string[] = [];
  if (step.resourceScope !== rule.resourceScope || (rule.stopOnScopeChange && step.scopeChanged))
    reasons.push('SCOPE_CHANGED');
  if (!count(step.changes) || !count(rule.maxChanges) || step.changes >= rule.maxChanges)
    reasons.push('CHANGE_LIMIT');
  const elapsed = (now - Date.parse(rule.startedAt)) / 60_000;
  if (!(finite(rule.maxDurationMinutes) && elapsed >= 0 && elapsed < rule.maxDurationMinutes))
    reasons.push('DURATION_LIMIT');
  if (!finite(step.costIncreasePercent) || !finite(rule.maxCostIncreasePercent) ||
      step.costIncreasePercent > rule.maxCostIncreasePercent) reasons.push('COST_LIMIT');
  if (!Object.keys(step.parameters).length) reasons.push('EMPTY_STEP');
  for (const [key, value] of Object.entries(step.parameters)) {
    const range = Object.hasOwn(rule.ranges, key) && rule.ranges[key];
    if (!range || !finite(value) || !finite(range.min) || !finite(range.max) || value < range.min || value > range.max)
      reasons.push('PARAMETER_OUT_OF_RANGE');
  }
  for (const [metric, { floor, ceiling }] of Object.entries(rule.metrics)) {
    const value = step.metrics[metric];
    if (value === undefined || !finite(value)) {
      if (rule.stopOnMetricUnavailable) reasons.push('METRIC_UNAVAILABLE');
    } else if ((floor !== undefined && (!finite(floor) || value < floor)) ||
        (ceiling !== undefined && (!finite(ceiling) || value > ceiling))) reasons.push('METRIC_INVARIANT');
  }
  return { allowed: !reasons.length, reasons };
}

export interface StandingGrantRule {
  ruleId: string;
  resourceScope: string;
  issuedAt: string;
  expiresAt: string;
  revoked: boolean;
  maxPerHour: number;
  maxPerDay: number;
  maxUnfinishedObservations: number;
  maxCumulativeImpact: number;
  ttlMinutes?: number;
}
export interface StandingEvidence {
  sourceProven: boolean;
  buildProven: boolean;
  deltaAuthority: boolean;
  infoFlowOk: boolean;
  unknownExternalDependencies: number;
  targetCapAndKillSwitchActive: boolean;
  verificationDepth: VerificationDepth;
  hasPendingReconcile: boolean;
  hourlyCount: number;
  dailyCount: number;
  unfinishedObservations: number;
  cumulativeImpact: number;
  requestedImpact: number;
}

export function evaluateStandingAdmission(rule: StandingGrantRule, evidence: StandingEvidence,
  batch: EffectBatch, now = Date.now()) {
  const reasons: string[] = [];
  const check = (ok: boolean, code: string) => { if (!ok) reasons.push(code); };
  const start = Date.parse(rule.issuedAt);
  const end = Date.parse(rule.expiresAt);
  const ttl = rule.ttlMinutes ?? 10;
  const expires = Math.min(end, now + ttl * 60_000);
  check(rule.revoked === false, 'RULE_REVOKED');
  check(start <= now && now < end && end - start <= 30 * 86_400_000, 'RULE_EXPIRED_OR_INVALID');
  check(count(ttl) && ttl >= 5 && ttl <= 15 && expires - now >= 300_000, 'INVALID_TTL');
  check(rule.resourceScope === batch.resourceScope && !!rule.ruleId, 'SCOPE_MISMATCH');
  check(evidence.sourceProven === true && evidence.buildProven === true, 'PROVENANCE_REQUIRED');
  check(evidence.deltaAuthority === false, 'AUTHORITY_REVIEW');
  check(evidence.infoFlowOk === true, 'INFO_FLOW_DENIED');
  check(evidence.unknownExternalDependencies === 0, 'UNKNOWN_DEPENDENCIES');
  check(evidence.targetCapAndKillSwitchActive === true, 'TARGET_GUARDS_REQUIRED');
  check(['V3', 'V4', 'V5'].includes(evidence.verificationDepth), 'INSUFFICIENT_DEPTH');
  check(evidence.hasPendingReconcile === false, 'PENDING_RECONCILE');
  const below = (used: number, max: number) => count(used) && count(max) && used < max;
  check(below(evidence.hourlyCount, rule.maxPerHour), 'HOURLY_LIMIT');
  check(below(evidence.dailyCount, rule.maxPerDay), 'DAILY_LIMIT');
  check(below(evidence.unfinishedObservations, rule.maxUnfinishedObservations), 'OBSERVATION_LIMIT');
  const { cumulativeImpact, requestedImpact } = evidence;
  check(finite(cumulativeImpact) && cumulativeImpact >= 0 && finite(requestedImpact) && requestedImpact > 0 &&
    finite(rule.maxCumulativeImpact) && cumulativeImpact + requestedImpact <= rule.maxCumulativeImpact, 'IMPACT_LIMIT');
  if (reasons.length) return { admitted: false, tier: evidence.deltaAuthority === false ? 'T3-B' : 'T4', reasons } as const;
  return { admitted: true, tier: 'T3-A', reasons,
    grant: bind(batch, rule.ruleId, new Date(expires).toISOString(), 'T3-A') } as const;
}

// The protected caller supplies live metrics and accumulated usage. The value comes from the actual change.
export function deriveExplorationGrant(rule: BoundedExplorationGrant, batch: EffectBatch,
  observation: Omit<ExplorationStep, 'parameters' | 'resourceScope'>, now = Date.now()) {
  const item = batch.items[0];
  if (batch.items.length !== 1 || item.family !== 'pointer.switch') throw Error('EXPLORATION_SCOPE');
  const { key, targetVersion } = item.payload;
  const value = Number(targetVersion);
  if (String(value) !== targetVersion) throw Error('PARAMETER_OUT_OF_RANGE');
  const decision = evaluateExplorationStep(rule, {
    ...observation, resourceScope: batch.resourceScope, parameters: { [key]: value },
  }, now);
  if (!decision.allowed) throw Error(decision.reasons.join(','));
  const end = Date.parse(rule.startedAt) + rule.maxDurationMinutes * 60_000;
  return bind(batch, rule.grantId, new Date(Math.min(end, now + 300_000)).toISOString(), 'B');
}

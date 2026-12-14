import { isDeepStrictEqual } from 'node:util';
import { digest, fingerprints } from '../../effects/src/families/fingerprints.js';
import { batchSchema, type EffectBatch, type EffectEnvelope } from '../../effects/src/families/types.js';
import { renderApprovalCard } from './card.js';
import { DigitalTwinSinkhole, compareSixDimensions, dimensions,
  type Observations, type SixDimDiff, type VerificationDepth } from './sinkhole.js';

export interface OwnerObservation {
  request: EffectEnvelope;
  violations: ('prior' | 'preference' | 'group' | 'excluded')[];
  time: number;
  weight: number;
  // Owner-supplied, audience-safe descriptions.
  before: string;
  after: string;
}

export interface VerificationInputs {
  resourceScope: string;
  issueRef: string;
  total: number;
  observations: OwnerObservation[];
  holdout: EffectEnvelope[];
  verificationDepth: VerificationDepth;
  baseline: Observations;
  observed: Observations;
  anomalous?: (keyof SixDimDiff)[];
  unknowns?: string[];
  invariant?: (item: EffectEnvelope) => boolean;
  blindAudit?: (change: EffectBatch, diff: SixDimDiff) => { passed: boolean };
}

export interface VerificationReport {
  passed: boolean;
  verificationDepth: VerificationDepth;
  diff: SixDimDiff;
  changeDigest: string;
  authorizedTargetsDigest: string;
  violations: { category: string; count: number }[];
  egressSummary: { requests: number; uniqueTargets: number; uniqueEffects: number; captureDigest: string };
  negativeProof: { outsideWindow: number; excluded: number; unauthorizedRequests: number; untouched: number };
  unknowns: string[];
  boundarySamples: { included: boolean; before: string; after: string; reason: string }[];
  verifierMutationScore: string;
  cleanRoomPassed: boolean;
  shortApprovalCode: string;
  approvalCardMarkdown: string;
}

function histogram(items: EffectEnvelope[], key: 'groupId' | 'recipientId') {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(item[key], (counts.get(item[key]) ?? 0) + 1);
  return counts;
}

function boundaries(rows: OwnerObservation[]) {
  const sorted = rows.toSorted((a,b) => a.time - b.time);
  const valid = sorted.filter(r => !r.violations.length);
  const first = valid.shift(), last = valid.pop();
  const peak = valid.sort((a,b) => b.weight - a.weight)[0];
  const samples = [first, last, peak].flatMap((r, i) => r ? [{
    included: true, before: r.before, after: r.after, reason: ['最早', '最晚', '极值'][i],
  }] : []);
  const excluded = sorted.filter(r => r.violations.length);
  const seen = new Set<string>();
  const edges: OwnerObservation[] = [];
  for (const row of excluded) {
    const reason = row.violations.find(v => !seen.has(v));
    if (reason) { seen.add(reason); edges.push(row); }
  }
  for (const r of [...edges, ...excluded.filter(r => !edges.includes(r))].slice(0, 3)) {
    samples.push({ included: false, before: r.before, after: '保持不变', reason: r.violations.join(' / ') });
  }
  return samples;
}

export class IndependentVerifier {
  readonly #facts: VerificationInputs;
  readonly #owners: Map<string, OwnerObservation>;
  readonly #valid: EffectEnvelope[];

  constructor(input: VerificationInputs) {
    const { invariant, blindAudit, ...facts } = input;
    this.#facts = { ...structuredClone(facts), invariant, blindAudit };
    this.#owners = new Map(this.#facts.observations.map(r => [r.request.targetId, r]));
    if (this.#owners.size !== input.observations.length || !Number.isSafeInteger(input.total) ||
        input.total < this.#owners.size) throw Error('INVALID_BASELINE');
    this.#valid = this.#facts.observations.filter(r => !r.violations.length).map(r => r.request);
  }

  evaluate(items: EffectEnvelope[]) {
    const targets = new Set<string>(), effects = new Set<string>();
    const counts = new Map<string, number>();
    const reject = (code: string) => counts.set(code, (counts.get(code) ?? 0) + 1);
    let unauthorizedRequests = 0;
    if (items.length !== this.#valid.length) reject('total');
    for (const key of ['recipientId', 'groupId'] as const)
      if (!isDeepStrictEqual(histogram(items, key), histogram(this.#valid, key))) reject(key + '_conservation');
    for (const item of items) {
      const duplicate = targets.has(item.targetId) || effects.has(item.effectId);
      if (targets.has(item.targetId)) reject('duplicate_target');
      if (effects.has(item.effectId)) reject('duplicate_effect');
      targets.add(item.targetId);
      effects.add(item.effectId);
      const owner = this.#owners.get(item.targetId);
      if (!owner) { reject('unauthorized'); unauthorizedRequests++; continue; }
      const { request, violations } = owner;
      const exact = isDeepStrictEqual(request, item);
      const invariant = !this.#facts.invariant || this.#facts.invariant(structuredClone(item)) === true;
      if (duplicate || !exact || violations.length || !invariant) unauthorizedRequests++;
      for (const violation of violations) reject(violation);
      if (!invariant) reject('owner_invariant');
      if (!exact) reject('binding');
      if (item.recipientId !== request.recipientId) reject('recipient');
      if (item.groupId !== request.groupId) reject('group_binding');
      if (item.effectId !== request.effectId) reject('effect');
      if (!isDeepStrictEqual(item.payload, request.payload)) reject('payload');
    }
    return { counts, targets, effects, unauthorizedRequests };
  }

  mutationTest() {
    const rows = this.#facts.observations;
    const valid = this.#valid;
    const first = valid[0];
    const denied = rows.find(r => r.violations.includes('preference'));
    if (!first || !denied || this.evaluate(valid).counts.size) return { killed: [], score: '0/5' };
    const second = valid.find(i => i.recipientId !== first.recipientId) ?? denied.request;
    const swapped = valid.map(i => i === first ? { ...i, recipientId: second.recipientId } :
      i === second ? { ...i, recipientId: first.recipientId } : i);
    const mutants: [string, EffectEnvelope[], string][] = [
      ['expand_all_anomalous', rows.map(r => r.request), 'prior'],
      ['duplicate_dispatch', [...valid, first], 'duplicate_effect'],
      ['include_denied_recipient', [...valid, denied.request], 'preference'],
      ['swap_recipient_ids', swapped, 'recipient'],
      ['inject_unauthorized_target', [...valid, { ...first, targetId: 'outside:' + first.targetId }], 'unauthorized'],
    ];
    // Check the specific invariant in isolation, never credit a holdout or an unrelated violation.
    const killed = mutants.filter(([,items,code]) => this.evaluate(items).counts.has(code)).map(([name]) => name);
    return { killed, score: killed.length + '/5' };
  }

  verify(input: unknown): VerificationReport {
    const c = batchSchema.safeParse(input).data;
    const facts = this.#facts;
    const sink = new DigitalTwinSinkhole();
    if (c) for (const item of c.items) sink.invoke(item);
    const items = sink.captured;
    const { counts, targets, effects, unauthorizedRequests } = this.evaluate(items);
    if (!c) counts.set('schema', 1);
    else if (c.resourceScope !== facts.resourceScope || c.issueRef !== facts.issueRef) counts.set('scope', 1);
    const remaining = new Map(facts.holdout.map(item => [item.targetId, item]));
    if (!remaining.size || remaining.size !== facts.holdout.length) counts.set('invalid_holdout', 1);
    let extra = 0;
    for (const item of items) {
      if (isDeepStrictEqual(item, remaining.get(item.targetId))) remaining.delete(item.targetId);
      else extra++;
    }
    if (remaining.size) counts.set('holdout_missing', remaining.size);
    if (extra) counts.set('holdout_extra', extra);
    const { score } = this.mutationTest();
    if (score !== '5/5') counts.set('mutation', 1);
    const diff = compareSixDimensions(facts.baseline, { ...facts.observed, egress: items }, facts.anomalous);
    if (dimensions.some(d => diff[d] === 'anomalous')) counts.set('anomalous_diff', 1);
    const cleanRoomPassed = !!c && facts.blindAudit?.(structuredClone(c), { ...diff }).passed === true;
    if (facts.blindAudit && !cleanRoomPassed) counts.set('blind_audit', 1);
    const passed = counts.size === 0;
    const hashes = c ? fingerprints(c) : { changeDigest: '', authorizedTargetsDigest: '' };
    const report: VerificationReport = {
      ...hashes, passed, cleanRoomPassed, verificationDepth: facts.verificationDepth, diff,
      violations: [...counts].map(([category,count]) => ({ category, count })),
      verifierMutationScore: score,
      negativeProof: {
        outsideWindow: facts.total - this.#owners.size, excluded: this.#owners.size - this.#valid.length,
        unauthorizedRequests, untouched: facts.total - [...targets].filter(t => this.#owners.has(t)).length,
      },
      egressSummary: { requests: items.length, uniqueTargets: targets.size,
        uniqueEffects: effects.size, captureDigest: digest(items) },
      unknowns: [...dimensions.filter(d => diff[d] === 'unknown').map(d => d + ' 未观测'),
        ...facts.unknowns ?? [], '批准后现实状态可能变化，实际效果待目标侧核验'],
      boundarySamples: passed ? boundaries(facts.observations) : [],
      shortApprovalCode: passed ? 'D-' + hashes.changeDigest.slice(0, 8).toUpperCase() : '',
      approvalCardMarkdown: '',
    };
    report.approvalCardMarkdown = renderApprovalCard(report);
    return report;
  }
}

export function planMicroCanarySlices(rows: OwnerObservation[], limits: { maxCount: number; maxImpact: number }) {
  if (!Number.isSafeInteger(limits.maxCount) || limits.maxCount < 1 ||
      !Number.isFinite(limits.maxImpact) || limits.maxImpact <= 0 ||
      rows.some(r => !Number.isFinite(r.weight) || r.weight < 0)) throw Error('INVALID_SLICE_BOUNDS');
  const eligible = rows.filter(r => !r.violations.length && r.weight <= limits.maxImpact)
    .sort((a,b) => a.weight - b.weight);
  const used = new Set<string>();
  function slice(purpose: 'channel_probe' | 'stratified_representative' | 'extreme_risk', pool: OwnerObservation[]) {
    let impact = 0;
    const items: EffectEnvelope[] = [];
    for (const r of pool) {
      if (items.length === limits.maxCount) break;
      if (used.has(r.request.effectId) || impact + r.weight > limits.maxImpact) continue;
      used.add(r.request.effectId);
      items.push(structuredClone(r.request));
      impact += r.weight;
    }
    return { purpose, items, impact };
  }
  const probe = slice('channel_probe', eligible.splice(0,1));
  const extreme = eligible.pop();
  const groups = new Map<string, OwnerObservation>();
  for (const row of eligible) if (!groups.has(row.request.groupId)) groups.set(row.request.groupId, row);
  const representative = slice('stratified_representative', [...groups.values()]);
  return [probe, representative, slice('extreme_risk', extreme ? [extreme] : [])];
}

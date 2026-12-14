import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { digest } from '../../effects/src/families/fingerprints.js';
import { batchSchema, type EffectBatch, type EffectFamily } from '../../effects/src/families/types.js';
import { dimensions, type SixDimDiff } from './sinkhole.js';

const text = z.string().trim().min(1);
const blindInput = z.strictObject({
  intent: text,
  contract: z.strictObject({
    resourceScope: text,
    invariants: z.array(z.strictObject({
      dimension: z.enum(dimensions), expected: z.enum(['matched', 'changed']),
    })).nonempty(),
    prohibitedActions: z.array(z.enum(['git.propose', 'artifact.publish', 'pointer.switch', 'data.patch',
      'infra.apply', 'job.run_bounded', 'external.invoke'] satisfies EffectFamily[])),
  }),
  baselineSummary: z.strictObject({
    baselineDigest: z.string().regex(/^[a-f0-9]{64}$/), expectedCount: z.int().positive(),
    ambiguityFlags: z.array(text), edgeCases: z.array(text),
  }),
});
type BlindInput = z.infer<typeof blindInput>;
type FrozenData = BlindInput['contract'] & BlindInput['baselineSummary'] & { intentDigest: string };
export type BlindExpectationSpec = Readonly<FrozenData & { specDigest: string; signature: string }>;

function signature(specDigest: string, key: Uint8Array) {
  if (key.length < 32) throw Error('INVALID_KEY');
  return createHmac('sha256', key).update('blind-spec-v1:' + specDigest).digest('hex');
}

export function freezeBlindExpectation<T extends BlindInput>(input: T & Record<Exclude<keyof T, keyof BlindInput>, never>,
  key: Uint8Array): BlindExpectationSpec {
  const { intent, contract, baselineSummary } = blindInput.parse(input);
  const data = { intentDigest: digest(intent), ...contract, ...baselineSummary };
  data.invariants.forEach(v => Object.freeze(v));
  for (const field of Object.values(data)) if (Array.isArray(field)) Object.freeze(field);
  const specDigest = digest(data);
  return Object.freeze({ ...data, specDigest, signature: signature(specDigest, key) });
}

export function auditAgainstFrozenSpec(spec: BlindExpectationSpec, expectedDigest: string, change: EffectBatch,
  diff: SixDimDiff, key: Uint8Array) {
  const { signature: mac, specDigest, ...body } = spec;
  if (specDigest !== expectedDigest || digest(body) !== specDigest || !/^[a-f0-9]{64}$/.test(mac) ||
      !timingSafeEqual(Buffer.from(mac), Buffer.from(signature(specDigest, key)))) throw Error('BLIND_SPEC_MISMATCH');
  const batch = batchSchema.parse(change);
  const violations: string[] = [];
  if (batch.resourceScope !== body.resourceScope) violations.push('SCOPE_MISMATCH');
  if (batch.items.length !== body.expectedCount) violations.push('COUNT_MISMATCH');
  if (batch.items.some(i => body.prohibitedActions.includes(i.family))) violations.push('PROHIBITED_ACTION');
  if (body.ambiguityFlags.length) violations.push('UNRESOLVED_AMBIGUITY');
  for (const { dimension, expected } of body.invariants)
    if (diff[dimension] !== expected) violations.push('INVARIANT_' + dimension);
  if (dimensions.some(d => diff[d] === 'anomalous')) violations.push('ANOMALOUS_DIFF');
  return { passed: !violations.length, violations, specDigest };
}

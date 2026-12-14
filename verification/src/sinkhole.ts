import { isDeepStrictEqual } from 'node:util';
import type { EffectEnvelope } from '../../effects/src/families/types.js';

export type VerificationDepth = 'V0' | 'V1' | 'V2' | 'V3' | 'V4' | 'V5';

export function maxAutomaticTierForDepth(depth: VerificationDepth) {
  switch (depth) {
    case 'V0': case 'V1': return 'T2';
    case 'V2': return 'T3-B';
    case 'V3': case 'V4': case 'V5': return 'T3-A';
    default: throw Error('INVALID_DEPTH');
  }
}

export const dimensions = ['output', 'state', 'egress', 'authority', 'resourceCost', 'timing'] as const;
type Dimension = typeof dimensions[number];
export type SixDimDiff = Record<Dimension, 'matched' | 'changed' | 'anomalous' | 'unknown'>;
export type Observations = Partial<Record<Dimension, unknown>>;

export function compareSixDimensions(baseline: Observations, candidate: Observations,
  anomalous: readonly Dimension[] = []): SixDimDiff {
  const result = {} as SixDimDiff;
  for (const key of dimensions) {
    result[key] = baseline[key] === undefined || candidate[key] === undefined ? 'unknown'
      : anomalous.includes(key) ? 'anomalous'
      : isDeepStrictEqual(baseline[key], candidate[key]) ? 'matched' : 'changed';
  }
  return result;
}

export class DigitalTwinSinkhole {
  readonly #items: EffectEnvelope[] = [];
  invoke(item: EffectEnvelope) { this.#items.push(structuredClone(item)); }
  get captured() { return structuredClone(this.#items); }
}

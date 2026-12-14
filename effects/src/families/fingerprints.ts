import { createHash } from 'node:crypto';
import type { EffectBatch } from './types.js';

export function digest(data: unknown) {
  const json = JSON.stringify(data, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v);
  return createHash('sha256').update(json).digest('hex');
}

export function fingerprints({ issueRef, resourceScope, items }: EffectBatch) {
  return {
    changeDigest: digest({ issueRef, resourceScope, items }),
    authorizedTargetsDigest: digest(items.map(i =>
      digest([i.family, i.targetId, i.recipientId, i.groupId, i.effectId])).sort()),
  };
}


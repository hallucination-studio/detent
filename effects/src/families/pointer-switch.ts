import { z } from 'zod';

const id = z.string().min(1);
const currentStepPercent = z.int().min(0).max(100).optional();
const percent = z.number().positive().max(100);
export const pointerRules = z.strictObject({
  keys: z.array(id), currentVersion: id, maxTtlSeconds: z.int().positive(),
  maxStepPercent: percent, currentStepPercent, recoveryAnchor: id,
});
export const pointerPayload = z.strictObject({
  key: id, expectedCurrentVersion: id, targetVersion: id, ttlSeconds: z.int().positive(),
  stepPercent: percent, currentStepPercent, recoveryAnchor: id,
});

export function validatePointerSwitch(input: z.infer<typeof pointerPayload>, policy: z.infer<typeof pointerRules>) {
  const p = pointerPayload.parse(input);
  const r = pointerRules.parse(policy);
  if (!r.keys.includes(p.key)) throw Error('POINTER_SCOPE_DENIED');
  if (p.expectedCurrentVersion !== r.currentVersion || p.currentStepPercent !== r.currentStepPercent ||
      (p.targetVersion === r.currentVersion && (r.currentStepPercent === undefined || p.stepPercent <= r.currentStepPercent)))
    throw Error('POINTER_CAS_REJECTED');
  if (p.ttlSeconds > r.maxTtlSeconds || p.stepPercent > r.maxStepPercent || p.recoveryAnchor !== r.recoveryAnchor)
    throw Error('POINTER_BOUNDS');
}

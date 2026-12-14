import { z } from 'zod';
import type { ShrinkOnlyKillSwitch } from '../../../effects/src/index.js';
import { gitSha } from './provenance.js';

const rate = z.number().min(0).max(1);
const latency = z.number().nonnegative();
const count = z.int().nonnegative();
export const CanarySloPolicy = z.strictObject({
  maxErrorRate: rate, maxP99Ms: latency, maxRestarts: count, requireReady: z.literal(true),
});
export type CanarySloPolicy = z.infer<typeof CanarySloPolicy>;
export interface CanaryObservation { errorRate: number; p99Ms: number; restarts: number; ready: boolean }

export function evaluateCanaryProbe(policy: CanarySloPolicy, obs: CanaryObservation) {
  const p = CanarySloPolicy.parse(policy);
  const breachReasons: string[] = [];
  if (obs.ready !== true) breachReasons.push('NOT_READY');
  if (!rate.safeParse(obs.errorRate).success || obs.errorRate > p.maxErrorRate) breachReasons.push('ERROR_RATE');
  if (!latency.safeParse(obs.p99Ms).success || obs.p99Ms > p.maxP99Ms) breachReasons.push('P99_LATENCY');
  if (!count.safeParse(obs.restarts).success || obs.restarts > p.maxRestarts) breachReasons.push('RESTARTS');
  const healthy = breachReasons.length === 0;
  return { healthy, breachReasons, action: healthy ? 'advance' as const : 'mechanical_rollback' as const };
}

// The target provides a restore-only capability pinned to the previously verified anchor.
// A failed restore leaves the independent hold in place.
export async function triggerMechanicalRollback(input: {
  resourceScope: string; rollbackSha: string; killSwitch: Pick<ShrinkOnlyKillSwitch, 'trigger'>;
  switchPointer: (rollbackSha: string, protectionEpoch: number) => void | Promise<void>;
  action?: 'degrade_readonly' | 'disable_non_critical_feature';
}) {
  const hold = await input.killSwitch.trigger(input.resourceScope, input.action ?? 'degrade_readonly');
  await input.switchPointer(gitSha.parse(input.rollbackSha), hold.protectionEpoch);
  return hold;
}

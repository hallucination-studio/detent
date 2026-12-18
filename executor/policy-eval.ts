import { runIsolatedModule } from './adapters/isolate.ts';
import { z } from 'zod';

export interface PolicyEvalInput {
  readonly operation: string;
  readonly project: string;
  readonly environment?: string;
  readonly timestampIso: string;
  readonly actorId?: string;
  readonly changedPaths?: readonly string[];
  readonly metadata?: Record<string, unknown>;
}
export interface PolicyCheckVerdict {
  readonly verdict: 'pass' | 'refuse' | 'require';
  readonly reason?: string;
  readonly minDistinctApprovers?: number;
  readonly requiredApprovers?: readonly string[];
}
export interface ApprovalRequirement {
  readonly eligibleApprovers: readonly string[];
  readonly minDistinctApprovers: number;
}

const verdict = z.strictObject({
  verdict: z.enum(['pass', 'refuse', 'require']), reason: z.string().max(512).optional(),
  minDistinctApprovers: z.int().positive().optional(), requiredApprovers: z.array(z.string().min(1)).optional(),
});
export async function evaluateCapabilityCheck(moduleSource: string, input: PolicyEvalInput, timeoutMs = 200): Promise<PolicyCheckVerdict> {
  const refused = { verdict: 'refuse', reason: 'CAPABILITY_CHECK_FAILED' } as const;
  try {
    return verdict.parse(await runIsolatedModule(moduleSource, 'default', input,
      { timeoutMs: Math.min(200, timeoutMs), maxOutputBytes: 65536 }));
  } catch { return refused; }
}

export function tightenApprovalPolicy(base: ApprovalRequirement, verdicts: readonly PolicyCheckVerdict[]):
  { allowed: true; requirement: ApprovalRequirement } | { allowed: false; reason: string } {
  let eligibleApprovers = [...new Set(base.eligibleApprovers)];
  let minDistinctApprovers = base.minDistinctApprovers;
  for (const v of verdicts) {
    if (!verdict.safeParse(v).success) return { allowed: false, reason: 'CAPABILITY_CHECK_FAILED' };
    if (v.verdict === 'refuse') return { allowed: false, reason: v.reason || 'POLICY_CHECK_REFUSED' };
    minDistinctApprovers = Math.max(minDistinctApprovers, v.minDistinctApprovers ?? 1);
    if (v.requiredApprovers?.length) eligibleApprovers = eligibleApprovers.filter(id => v.requiredApprovers!.includes(id));
  }
  if (!Number.isSafeInteger(minDistinctApprovers) || minDistinctApprovers < 1 || eligibleApprovers.length < minDistinctApprovers)
    return { allowed: false, reason: 'INSUFFICIENT_ELIGIBLE_APPROVERS' };
  return { allowed: true, requirement: { eligibleApprovers, minDistinctApprovers } };
}

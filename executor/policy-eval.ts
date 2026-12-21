import { runIsolatedModule } from './adapters/isolate.ts';
import type { AdapterCapabilities } from './adapters/schema.ts';
import { z } from 'zod';

export interface PolicyEvalInput {
  readonly operation: string;
  readonly project: string;
  readonly environment?: string;
  readonly timestampIso: string;
  readonly actorId?: string;
  readonly candidate?: unknown;
  readonly payload?: unknown;
  readonly resourceSlots?: Record<string, unknown>;
  readonly changedPaths?: readonly string[];
  readonly scopes?: readonly string[];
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

const MAX_CHECK_TIMEOUT_MS = 5000;
const MAX_CHECK_OUTPUT_BYTES = 2 * 1024 * 1024;

export async function evaluateCapabilityCheck(
  moduleSource: string,
  input: PolicyEvalInput,
  timeoutMs = 2000,
  maxOutputBytes = MAX_CHECK_OUTPUT_BYTES,
): Promise<PolicyCheckVerdict> {
  const refused = { verdict: 'refuse', reason: 'CAPABILITY_CHECK_FAILED' } as const;
  try {
    return verdict.parse(await runIsolatedModule(moduleSource, 'default', input, {
      timeoutMs: Math.min(MAX_CHECK_TIMEOUT_MS, timeoutMs),
      maxOutputBytes: Math.min(MAX_CHECK_OUTPUT_BYTES, maxOutputBytes),
    }));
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

export async function evaluateHubGovernance(input: {
  checks: readonly { scope: string; source: string }[];
  matchScopes: readonly string[];
  evalInput: PolicyEvalInput;
  base: ApprovalRequirement;
  capabilities?: Readonly<Pick<AdapterCapabilities, 'cas' | 'idempotency' | 'reconcilable'>>;
}): Promise<
  | { allowed: true; minApprovers: number; eligibleApprovers: readonly string[]; requiresHuman: boolean; verdicts: PolicyCheckVerdict[] }
  | { allowed: false; reason: string; verdicts: PolicyCheckVerdict[] }
> {
  const scopeSet = new Set(input.matchScopes);
  const verdicts = await Promise.all(
    input.checks.filter(check => scopeSet.has(check.scope)).map(check => evaluateCapabilityCheck(check.source, input.evalInput)),
  );
  const caps = input.capabilities;
  if (caps && (!caps.reconcilable || caps.cas === 'none' && caps.idempotency === 'none'))
    verdicts.push({ verdict: 'require', reason: 'WEAK_TARGET_CAPABILITY_REQUIRES_HUMAN' });
  const tightened = tightenApprovalPolicy(input.base, verdicts);
  if (!tightened.allowed) return { allowed: false, reason: tightened.reason, verdicts };
  return {
    allowed: true,
    minApprovers: tightened.requirement.minDistinctApprovers,
    eligibleApprovers: tightened.requirement.eligibleApprovers,
    requiresHuman: verdicts.some(v => v.verdict !== 'pass'),
    verdicts,
  };
}

import { runIsolatedModule } from './adapters/isolate.ts';
import { allowsPath } from './connectors/git.ts';
import { z } from 'zod';

export interface PolicyEvalInput {
  readonly operation: string;
  readonly project: string;
  readonly environment?: string;
  readonly timestampIso: string;
  readonly actorId?: string;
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
interface PolicyTimeWindow {
  readonly days?: readonly number[];
  readonly startHourUtc: number;
  readonly endHourUtc: number;
  readonly effect: 'allow' | 'require' | 'refuse';
  readonly minApprovers?: number;
  readonly reason?: string;
}
export interface DeclarativePolicyRule {
  readonly id: string;
  readonly description?: string;
  readonly minApprovers?: number;
  readonly requiredApprovers?: readonly string[];
  readonly scopes?: readonly string[];
  readonly environments?: readonly string[];
  readonly allowedPaths?: readonly string[];
  readonly blockedPaths?: readonly string[];
  readonly delegation?: 'allow' | 'deny' | 'require-human';
  readonly timeWindows?: readonly PolicyTimeWindow[];
  readonly effect?: 'require' | 'refuse';
  readonly reason?: string;
}

const verdict = z.strictObject({
  verdict: z.enum(['pass', 'refuse', 'require']), reason: z.string().max(512).optional(),
  minDistinctApprovers: z.int().positive().optional(), requiredApprovers: z.array(z.string().min(1)).optional(),
});

function matchesScope(rule: DeclarativePolicyRule, input: PolicyEvalInput): boolean {
  if (rule.environments?.length) {
    if (!input.environment || !rule.environments.includes(input.environment)) return false;
  }
  if (!rule.scopes?.length) return true;
  const active = new Set([input.operation, input.project, ...input.scopes ?? []]);
  return rule.scopes.some(scope => active.has(scope));
}

function matchesTimeWindow(window: PolicyTimeWindow, timestampIso: string): boolean {
  const date = new Date(timestampIso);
  if (Number.isNaN(date.getTime())) return false;
  if (window.days?.length && !window.days.includes(date.getUTCDay())) return false;
  const hour = date.getUTCHours();
  const { startHourUtc: start, endHourUtc: end } = window;
  if (start === end) return true;
  return start < end ? hour >= start && hour < end : hour >= start || hour < end;
}

/**
 * Evaluates declarative `hub/policies/*.yaml` rules against the frozen evaluation input.
 * Always monotonic: rules can only tighten quorum, narrow approvers, require human review,
 * or refuse an operation — never loosen permissions.
 */
export function evaluateDeclarativePolicy(
  rules: readonly DeclarativePolicyRule[],
  input: PolicyEvalInput,
): PolicyCheckVerdict[] {
  const verdicts: PolicyCheckVerdict[] = [];
  const paths = input.changedPaths ?? [];
  for (const rule of rules) {
    if (!matchesScope(rule, input)) continue;
    if (rule.effect === 'refuse') {
      verdicts.push({ verdict: 'refuse', reason: rule.reason || 'POLICY_RULE_REFUSED:' + rule.id });
      continue;
    }
    if (rule.allowedPaths?.length && paths.some(p => !allowsPath([...rule.allowedPaths!], p))) {
      verdicts.push({ verdict: 'refuse', reason: rule.reason || 'PATH_NOT_ALLOWED:' + rule.id });
      continue;
    }
    if (rule.blockedPaths?.length && paths.some(p => allowsPath([...rule.blockedPaths!], p))) {
      verdicts.push({ verdict: 'refuse', reason: rule.reason || 'PATH_BLOCKED:' + rule.id });
      continue;
    }
    for (const window of rule.timeWindows ?? []) {
      if (!matchesTimeWindow(window, input.timestampIso)) continue;
      if (window.effect === 'refuse') {
        verdicts.push({ verdict: 'refuse', reason: window.reason || rule.reason || 'TIME_WINDOW_REFUSED:' + rule.id });
      } else if (window.effect === 'require') {
        verdicts.push({
          verdict: 'require',
          reason: window.reason || rule.reason || 'TIME_WINDOW_REVIEW:' + rule.id,
          ...(window.minApprovers !== undefined && { minDistinctApprovers: window.minApprovers }),
        });
      }
    }
    const requiresHuman = rule.delegation === 'deny' || rule.delegation === 'require-human';
    if (requiresHuman || rule.minApprovers !== undefined || rule.requiredApprovers?.length) {
      verdicts.push({
        verdict: 'require',
        ...(rule.reason ? { reason: rule.reason } : requiresHuman ? { reason: 'DELEGATION_DENIED:' + rule.id } : {}),
        ...(rule.minApprovers !== undefined && { minDistinctApprovers: rule.minApprovers }),
        ...(rule.requiredApprovers?.length && { requiredApprovers: [...rule.requiredApprovers] }),
      });
    }
  }
  return verdicts;
}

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

/**
 * Combined governance evaluator enforcing both declarative `hub/policies/*.yaml` rules
 * and isolated `policies/**\/checks/*.mjs` capability checks.
 */
export async function evaluateHubGovernance(input: {
  rules: readonly DeclarativePolicyRule[];
  checks: readonly { scope: string; source: string }[];
  matchScopes: readonly string[];
  evalInput: PolicyEvalInput;
  base: ApprovalRequirement;
}): Promise<
  | { allowed: true; minApprovers: number; eligibleApprovers: readonly string[]; requiresHuman: boolean; verdicts: PolicyCheckVerdict[] }
  | { allowed: false; reason: string; verdicts: PolicyCheckVerdict[] }
> {
  const scopeSet = new Set(input.matchScopes);
  const declarative = evaluateDeclarativePolicy(input.rules, {
    ...input.evalInput,
    scopes: [...new Set([...input.evalInput.scopes ?? [], ...input.matchScopes])],
  });
  const scripted = await Promise.all(
    input.checks.filter(check => scopeSet.has(check.scope)).map(check => evaluateCapabilityCheck(check.source, input.evalInput)),
  );
  const verdicts = [...declarative, ...scripted];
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

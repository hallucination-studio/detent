import { execFile } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const runner = `
import { readFileSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
const input = JSON.parse(readFileSync(0, 'utf8'));
const checkUrl = new URL('./check.mjs', import.meta.url).href;
const stringify = JSON.stringify;
delete globalThis.fetch;
delete globalThis.WebSocket;
delete globalThis.EventSource;
delete globalThis.console;
delete globalThis.process;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== checkUrl) throw Error('IMPORT_DENIED');
    return nextResolve(specifier, context);
  }
});
const mod = await import(checkUrl);
const output = await mod.default(Object.freeze(input));
if (!output || typeof output !== 'object' || Array.isArray(output)) throw Error('INVALID_VERDICT');
writeFileSync(1, stringify(output));
`;

export async function evaluateCapabilityCheck(moduleSource: string, input: PolicyEvalInput, timeoutMs = 200): Promise<PolicyCheckVerdict> {
  const refused = { verdict: 'refuse', reason: 'CAPABILITY_CHECK_FAILED' } as const;
  let dir: string | undefined;
  try {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || Buffer.byteLength(moduleSource) > 65536) return refused;
    const data = JSON.stringify(input);
    dir = mkdtempSync(join(realpathSync(tmpdir()), 'detent-check-'));
    const main = join(dir, 'runner.mjs');
    writeFileSync(main, runner, { mode: 0o400 });
    writeFileSync(join(dir, 'check.mjs'), moduleSource, { mode: 0o400 });
    const args = ['--permission', '--allow-fs-read=' + dir, '--disallow-code-generation-from-strings', main];
    const raw = await new Promise<string>((resolve, reject) => {
      const child = execFile(process.execPath, args, { cwd: dir, env: {}, timeout: Math.min(200, timeoutMs),
        killSignal: 'SIGKILL', maxBuffer: 65536 }, (error, stdout) => error ? reject(error) : resolve(stdout));
      child.stdin!.on('error', reject);
      child.stdin!.end(data);
    });
    return verdict.parse(JSON.parse(raw));
  } catch { return refused; }
  finally { if (dir) rmSync(dir, { recursive: true, force: true }); }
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

import { lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { decodeYaml, readProtected, verifySop } from '../constitution/verify-sop-dag.js';
import { createReleaseManifest, type Manifest, type Policy, type ReleaseFacts, type ReleaseRequest } from './release.js';
import { redact } from './skill-verify.js';

export interface ShadowExperimentResult {
  path: string;
  verdict: 'equivalent' | 'more_restrictive' | 'less_restrictive' | 'not_observable' |
    'would_have_blocked' | 'stale_baseline' | 'evaluation_error';
  detail?: string;
  expected_baseline_sha256?: string;
  live_sop_sha256?: string;
  rollout_observability?: 'not_observable';
}

function compare(path: string, live: Manifest, candidate: Manifest): ShadowExperimentResult {
  if (JSON.stringify(candidate.rollout) !== JSON.stringify(live.rollout)) {
    return {
      path, verdict: 'not_observable', rollout_observability: 'not_observable',
      detail: 'live waves ' + JSON.stringify(live.rollout) + ', counterfactual waves ' + JSON.stringify(candidate.rollout),
    };
  }
  // Positive values tighten policy. A role substitution changes both directions.
  const changes = [
    candidate.min_approvals - live.min_approvals,
    candidate.bake_minutes - live.bake_minutes,
    live.auto_rollback_on.error_rate_gt - candidate.auto_rollback_on.error_rate_gt,
    live.auto_rollback_on.p99_ms_gt - candidate.auto_rollback_on.p99_ms_gt,
    ...candidate.required_roles.filter((role) => !live.required_roles.includes(role)).map(() => 1),
    ...live.required_roles.filter((role) => !candidate.required_roles.includes(role)).map(() => -1),
  ];
  const tighter = changes.some((n) => n > 0), looser = changes.some((n) => n < 0);
  if (tighter && looser) return { path, verdict: 'not_observable', detail: 'mixed policy changes' };
  return { path, verdict: tighter ? 'more_restrictive' : looser ? 'less_restrictive' : 'equivalent' };
}

export function evaluateShadowExperiments(
  root: string, service: string, liveManifest: Manifest, policy: Policy,
  req: ReleaseRequest, facts: ReleaseFacts, now = new Date(),
): ShadowExperimentResult[] {
  const dir = join(root, 'sop/experiments');
  const results: ShadowExperimentResult[] = [];
  if (!lstatSync(join(root, 'sop'), { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return results;
  const files = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sop.yml')).map((e) => e.name).sort();
  for (const file of files) {
    const path = 'sop/experiments/' + file;
    try {
      const content = readProtected(root, path);
      const raw = decodeYaml(content) as { service?: unknown; scope?: unknown; extends?: unknown } | null;
      // Filter direct bindings before validation so another service never sees their errors.
      if (Array.isArray(raw?.scope) && raw.scope.length) {
        if (!raw.scope.includes(service)) continue;
      } else if (raw?.service !== undefined) {
        if (raw.service !== service) continue;
      } else if (typeof raw?.extends === 'string') {
        const inherited = /^sop\/services\/([a-z][a-z0-9_-]*)\.sop\.yml$/.exec(raw.extends)?.[1];
        if (inherited && inherited !== service) continue;
      }
      const verification = verifySop(path, { root, content });
      if (!verification.ok) throw Error(verification.message);
      const sop = verification.sop;
      if (sop.scope?.length ? !sop.scope.includes(service) : sop.service !== undefined && sop.service !== service) continue;
      if (sop.baseline_sop_sha256 && sop.baseline_sop_sha256 !== liveManifest.sop_sha256) {
        results.push({
          path, verdict: 'stale_baseline', expected_baseline_sha256: sop.baseline_sop_sha256,
          live_sop_sha256: liveManifest.sop_sha256, detail: 'baseline SOP changed',
        });
        continue;
      }
      let candidate: Manifest;
      try {
        candidate = createReleaseManifest({ ...sop, service }, policy, structuredClone(req), structuredClone(facts), now);
      } catch (error) {
        results.push({ path, verdict: 'would_have_blocked', detail: redact(error instanceof Error ? error.message : 'invalid evidence') });
        continue;
      }
      if (candidate.target_tier === 'prod' && candidate.escalation_flags.includes('freeze') &&
          (!sop.break_glass || sop.freeze_windows.some((w) => !w.allow_break_glass)) &&
          (!liveManifest.escalation_flags.includes('freeze') || liveManifest.break_glass)) {
        results.push({ path, verdict: 'would_have_blocked', detail: 'deployment_frozen' });
        continue;
      }
      results.push(compare(path, liveManifest, candidate));
    } catch (error) {
      results.push({ path, verdict: 'evaluation_error', detail: redact(error instanceof Error ? error.message : 'invalid experiment') });
    }
  }
  return results;
}

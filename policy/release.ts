import { createHash } from 'node:crypto';
import { matchesGlob } from 'node:path';
import { z } from 'zod';
import { decodeYaml, readProtected, type Environment, type Sop } from '../constitution/verify-sop-dag.js';

const slug = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const user = z.string().regex(/^[a-zA-Z0-9][\w.-]{0,100}$/);
const nonempty = z.array(slug).min(1);
const target = z.strictObject({
  assets: nonempty,
  checks: z.tuple([z.literal('version'), z.literal('readiness'), z.literal('restarts')]),
});
const environments = z.strictObject({
  version: z.literal(1),
  promotion: z.tuple([z.literal('dev'), z.literal('staging'), z.literal('prod')]),
  services: z.record(
    slug,
    z.strictObject({
      deny_assets: z.array(slug),
      targets: z.strictObject({ dev: target, staging: target, prod: target }),
    }),
  ),
});
const approvers = z.strictObject({
  version: z.literal(1),
  roles: z.record(slug, z.array(user).min(1)),
  environments: z.strictObject({ dev: z.array(slug), staging: z.array(slug), prod: nonempty }),
  skills: z.strictObject({
    allowed: z.literal('skills/**/*.md'),
    low_risk_requires_regression: z.literal(true),
  }),
});
export function loadPolicy(root = process.cwd()) {
  return {
    environments: environments.parse(decodeYaml(readProtected(root, 'policy/environments.yml'))),
    approvers: approvers.parse(decodeYaml(readProtected(root, 'policy/approvers.yml'))),
  };
}
export type Policy = ReturnType<typeof loadPolicy>;
export const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const releaseRequest = z.strictObject({
  projectId: z.number().int().positive(),
  issueIid: z.number().int().positive(),
  speakerId: z.number().int().positive(),
  service: slug,
  target_env: z.enum(['dev', 'staging', 'prod']),
  git_sha: sha,
  image_digest: digest,
  linked_issues: z.array(z.string().max(350)).max(100).default([]),
});
export type ReleaseRequest = z.infer<typeof releaseRequest>;
const evidence = z.strictObject({
  sha,
  digest,
  green: z.literal(true),
  url: z.url(),
  finished_at: z.iso.datetime({ offset: true }),
  job_id: z.number().int().positive(),
});
export type Evidence = z.infer<typeof evidence>;
export interface ReleaseFacts {
  protected_sha: string;
  build: Evidence;
  staging: Evidence | null;
  expected_prod_base_sha: string;
  changed_paths: string[];
  gitlab_freeze: boolean;
}
export interface Manifest extends ReleaseRequest {
  expected_prod_base_sha: string;
  evidence_expires_at: string;
  build: Evidence;
  staging: Evidence | null;
  targets: string[];
  checks: string[];
  risk_tier: 'normal' | 'high';
  escalation_flags: string[];
  required_roles: string[];
  min_approvals: number;
  rollout: number[];
  bake_minutes: number;
  auto_rollback_on: { error_rate_gt: number; p99_ms_gt: number };
  rollback_sha: string;
  sop_sha256: string;
  break_glass: boolean;
}
function sorted(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sorted);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, sorted(v)]),
    );
  if (typeof value === 'number' && !Number.isFinite(value)) throw Error('invalid number');
  return value;
}
export function canonicalJson(value: unknown) {
  return JSON.stringify(sorted(value));
}
export function manifestSha256(value: unknown) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}
function unique(xs: string[]) {
  return [...new Set(xs)].sort();
}
export function freezeActive(sop: Sop, now: Date): boolean {
  return sop.freeze_windows.some((w) => {
    const hour = Number(
      new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: w.tz }).format(now),
    );
    const [start, end] = w.cron.split(' ')[1]!.split('-').map(Number);
    return hour >= start! && hour < end!;
  });
}
export function createReleaseManifest(
  sop: Sop,
  policy: Policy,
  input: ReleaseRequest,
  facts: ReleaseFacts,
  now = new Date(),
): Manifest {
  const request = releaseRequest.parse(input);
  const config = policy.environments.services[request.service];
  if (!config || (sop.service && sop.service !== request.service)) throw Error('target_denied');
  const destination = config.targets[request.target_env];
  if (destination.assets.some((a) => config.deny_assets.includes(a))) throw Error('asset_denied');
  const build = evidence.parse(facts.build);
  const prod = request.target_env === 'prod';
  if (
    facts.protected_sha !== request.git_sha ||
    build.sha !== request.git_sha ||
    build.digest !== request.image_digest
  )
    throw Error('build_mismatch');
  const staging = prod ? evidence.parse(facts.staging) : null;
  if (staging && (staging.sha !== build.sha || staging.digest !== build.digest))
    throw Error('staging_mismatch');
  const canary = stageForTarget(sop, 'prod');
  const prerequisites = new Set(canary.needs);
  for (const id of prerequisites) {
    const parent = sop.stages.find((stage) => stage.id === id);
    if (!parent) throw Error('missing_prerequisite');
    for (const need of parent.needs) prerequisites.add(need);
  }
  const preceding = sop.stages.filter((stage) => prerequisites.has(stage.id));
  const ttls = preceding.filter((stage) => stage.env === 'staging').map((stage) => stage.with.evidence_ttl);
  if (!ttls.length || ttls.some((ttl) => typeof ttl !== 'string')) throw Error('no_staging_ttl');
  const timestamp = Date.parse((staging ?? build).finished_at),
    expiry = timestamp + Math.min(...ttls.map((ttl) => parseInt(String(ttl), 10))) * 3_600_000;
  if (!Number.isFinite(timestamp) || timestamp > now.getTime() || expiry <= now.getTime())
    throw Error('evidence_expired');
  const baseline = sha.parse(facts.expected_prod_base_sha);
  const gates = preceding.filter((stage) => stage.uses === 'block/human_approval_gate');
  if (!gates.length) throw Error('invalid_sop');
  const matching = sop.risk_escalation.filter((rule) =>
    facts.changed_paths.some((path) => rule.when.diff_matches.some((glob) => matchesGlob(path, glob))),
  );
  const ddl = facts.changed_paths.some((p) => /^(?:migrations\/|db\/migrations\/)|\.sql$/i.test(p));
  const core = facts.changed_paths.some((p) => /^src\/(payment|billing)\//.test(p));
  const freeze = facts.gitlab_freeze || freezeActive(sop, now);
  const flags = [
    ...(ddl ? ['ddl'] : []),
    ...(core ? ['core'] : []),
    ...(freeze ? ['freeze'] : []),
    ...(matching.length ? ['sop_path'] : []),
  ];
  const high = flags.length > 0 || sop.risk === 'high';
  const roles = prod
    ? unique([
        ...policy.approvers.environments.prod,
        ...(ddl ? ['dba', 'tech-lead'] : []),
        ...(core || freeze || sop.risk === 'high' ? ['tech-lead'] : []),
        ...matching.flatMap((r) => r.add_approvers.map((s) => s.slice(5))),
        ...(sop.break_glass ? ['on-call'] : []),
      ])
    : [];
  if (roles.some((r) => !policy.approvers.roles[r])) throw Error('unknown_approver_role');
  const steps = canary.with.steps as number[];
  const constrained = matching.map((r) => r.override_rollout);
  if (high) constrained.push([5, 25, 100]);
  const rollout = constrained.length ? [...new Set(constrained.flat())].sort((a, b) => a - b) : steps;
  return {
    ...request,
    linked_issues: unique(request.linked_issues),
    expected_prod_base_sha: baseline,
    evidence_expires_at: new Date(expiry).toISOString(),
    build,
    staging,
    targets: unique(destination.assets),
    checks: destination.checks,
    risk_tier: high ? 'high' : 'normal',
    escalation_flags: flags,
    required_roles: roles,
    min_approvals: prod ? Math.max(...gates.map((gate) => Number(gate.with.min_approvals)), high ? 2 : 1) : 0,
    rollout: prod ? rollout : [100],
    bake_minutes: Number(canary.with.bake_minutes),
    auto_rollback_on: canary.with.auto_rollback_on as Manifest['auto_rollback_on'],
    rollback_sha: baseline,
    sop_sha256: manifestSha256(sop),
    break_glass: !!sop.break_glass,
  };
}
export interface Approval {
  userId: number;
  username: string;
  bot: boolean;
  active: boolean;
  manifest_sha256: string;
}
export function verifyRelease(
  sop: Sop,
  policy: Policy,
  manifest: Manifest,
  approvedDigest: string,
  facts: ReleaseFacts,
  records: Approval[],
  now = new Date(),
): void {
  if (approvedDigest !== manifestSha256(manifest)) throw Error('manifest_sha256_mismatch');
  if (facts.expected_prod_base_sha !== manifest.expected_prod_base_sha) throw Error('baseline_drift');
  const request = releaseRequest.parse(
    Object.fromEntries(Object.keys(releaseRequest.shape).map((k) => [k, manifest[k as keyof Manifest]])),
  );
  const recomputed = createReleaseManifest(sop, policy, request, facts, now);
  if (manifestSha256(recomputed) !== approvedDigest) throw Error('release_facts_changed');
  if (manifest.target_env !== 'prod') return;
  const allowed = records.filter(
    (a) =>
      !a.bot &&
      a.active &&
      a.userId !== manifest.speakerId &&
      a.manifest_sha256 === approvedDigest &&
      manifest.required_roles.some((role) => policy.approvers.roles[role]?.includes(a.username)),
  );
  if (
    new Set(allowed.map((a) => a.userId)).size < manifest.min_approvals ||
    manifest.required_roles.some(
      (role) => !allowed.some((a) => policy.approvers.roles[role]?.includes(a.username)),
    )
  )
    throw Error('approval_required');
  if (
    manifest.required_roles.includes('dba') &&
    manifest.required_roles.includes('tech-lead') &&
    !allowed.some(
      (a) =>
        policy.approvers.roles.dba?.includes(a.username) &&
        allowed.some(
          (b) => b.userId !== a.userId && policy.approvers.roles['tech-lead']?.includes(b.username),
        ),
    )
  )
    throw Error('independent_cross_role_approval_required');
  if (
    manifest.escalation_flags.includes('freeze') &&
    (!sop.break_glass || sop.freeze_windows.some((w) => !w.allow_break_glass))
  )
    throw Error('deployment_frozen');
}
export function stageForTarget(sop: Sop, env: Environment) {
  const stage = sop.stages.find((s) => s.env === env);
  if (!stage) throw Error('missing target stage');
  return stage;
}

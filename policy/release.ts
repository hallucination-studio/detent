import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join, matchesGlob } from 'node:path';
import { z } from 'zod';
import {
  decodeYaml, readProtected, requireSop, securityTier, stageTier, type SecurityTier, type Sop,
} from '../constitution/verify-sop-dag.js';

const slug = z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/);
const user = z.string().regex(/^[a-zA-Z0-9][\w.-]{0,100}$/);
const nonempty = z.array(slug).min(1);
const pathNamespace = z.string().regex(/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/);
const relativePath = z.string().regex(/^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[\w./-]+$/);
const source = z.strictObject({
  project: pathNamespace.optional(),
  project_id: z.int().positive().optional(),
  path_prefixes: z.array(relativePath).optional(),
  build: z.strictObject({
    job: z.string().trim().min(1).optional(),
    artifact_path: relativePath.optional(),
  }).optional(),
}).refine((s) => s.project !== undefined || s.project_id !== undefined, 'missing project binding');
const dependency = z.strictObject({ service: slug, target_env: slug });
const target = z.strictObject({
  tier: securityTier,
  requires: z.array(slug).default([]),
  dependencies: z.array(dependency).max(8).optional(),
  assets: nonempty,
  checks: z.tuple([z.literal('version'), z.literal('readiness'), z.literal('restarts')]),
  lock_domain: z.string().regex(/^[a-z][a-z0-9_-]{0,62}(?:\/[a-z][a-z0-9_-]{0,62}){0,2}$/).optional(),
  evidence_ttl: z.string().regex(/^(?:[1-9]|1[0-9]|2[0-4])h$/).optional(),
});
const contract = z.strictObject({
  projects: z.array(pathNamespace).optional(),
  project_ids: z.array(z.int().positive()).optional(),
  sources: z.array(source).optional(),
  sop: z.string().regex(/^sop\/(?!experiments\/)(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+\.sop\.yml$/).optional(),
  deny_assets: z.array(slug).default([]),
  targets: z.record(slug, target),
}).superRefine(({ projects, project_ids, sources, targets }, ctx) => {
  const reject = (message: string) => ctx.addIssue({ code: 'custom', message });
  if (!projects?.length && !project_ids?.length && !sources?.length) reject('missing project binding');
  if (!Object.keys(targets).length) reject('missing targets');
  const rank = { dev: 0, pre_prod: 1, prod: 2 };
  const visiting = new Set<string>();
  const verified = new Map<string, boolean>();
  function reachesPreProd(name: string): boolean {
    if (verified.has(name)) return verified.get(name)!;
    if (visiting.has(name)) {
      reject('cyclic requires: ' + name);
      return false;
    }
    visiting.add(name);
    const current = targets[name];
    let pre = false;
    for (const req of current.requires) {
      if (!Object.hasOwn(targets, req)) {
        reject('unknown prerequisite: ' + req);
        continue;
      }
      if (rank[targets[req].tier] > rank[current.tier]) reject('higher tier prerequisite: ' + req);
      if (reachesPreProd(req)) pre = true;
    }
    if (current.tier === 'prod' && !pre) reject('production requires pre_prod: ' + name);
    visiting.delete(name);
    verified.set(name, pre || current.tier === 'pre_prod');
    return verified.get(name)!;
  }
  for (const name of Object.keys(targets)) reachesPreProd(name);
});
const environments = z.strictObject({
  version: z.literal(2),
  services: z.record(slug, contract),
}).superRefine(({ services }, ctx) => {
  const reject = (message: string) => ctx.addIssue({ code: 'custom', message });
  const graph = new Map<string, string[]>();
  for (const [service, contract] of Object.entries(services)) {
    for (const [env, target] of Object.entries(contract.targets)) {
      const node = service + '/' + env;
      const edges = new Set(target.requires.map((req) => service + '/' + req));
      for (const dep of target.dependencies ?? []) {
        const key = dep.service + '/' + dep.target_env;
        if (!Object.hasOwn(services, dep.service) || !Object.hasOwn(services[dep.service].targets, dep.target_env))
          reject('unknown dependency: ' + key);
        if (key === node) reject('self dependency: ' + key);
        if (edges.has(key)) reject('duplicate dependency: ' + key);
        edges.add(key);
      }
      graph.set(node, [...edges]);
    }
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  function visit(node: string) {
    if (visited.has(node)) return;
    if (visiting.has(node)) return reject('cyclic dependencies');
    visiting.add(node);
    for (const edge of graph.get(node) ?? []) visit(edge);
    visiting.delete(node);
    visited.add(node);
  }
  for (const node of graph.keys()) visit(node);
});
const approvers = z.strictObject({
  version: z.literal(1),
  roles: z.record(slug, z.array(user).min(1)),
  environments: z.record(slug, z.array(slug)),
  tiers: z.strictObject({
    dev: z.array(slug).optional(),
    pre_prod: z.array(slug).optional(),
    prod: nonempty.optional(),
  }).optional(),
  skills: z.strictObject({
    allowed: z.literal('skills/**/*.md'),
    low_risk_requires_regression: z.literal(true),
    require_human_review: z.literal(true).optional(),
  }),
}).refine((a) => !!(a.environments.prod?.length || a.tiers?.prod?.length), 'missing production roles');
export function loadPolicy(root = process.cwd()) {
  return {
    environments: environments.parse(decodeYaml(readProtected(root, 'policy/environments.yml'))),
    approvers: approvers.parse(decodeYaml(readProtected(root, 'policy/approvers.yml'))),
  };
}
export type Policy = ReturnType<typeof loadPolicy>;
export type ProjectRef = { projectId: number; pathWithNamespace?: string };
export type ServiceContract = z.infer<typeof contract>;
export type ServiceSource = z.infer<typeof source>;
export type TargetContract = z.infer<typeof target>;
export interface ResolvedServiceBinding {
  service: string;
  contract: ServiceContract;
  source?: ServiceSource;
  build: { job: string; artifact_path: string };
  path_prefixes?: string[];
}

export function allowedProjectIds(env: NodeJS.ProcessEnv = process.env): number[] {
  const ids = (env.DETENT_PROJECT_IDS || env.GITLAB_PROJECT_IDS || env.DETENT_ORDERS_PROJECT_IDS || '')
    .split(',').map((s) => s.trim());
  if (!ids.every((s) => /^[1-9]\d*$/.test(s) && Number.isSafeInteger(Number(s))))
    throw Error('missing DETENT_PROJECT_IDS');
  return ids.map(Number);
}

function matchBinding(service: string, contract: ServiceContract, project: ProjectRef): ResolvedServiceBinding | null {
  const matches = (name: string) => name.toLowerCase() === project.pathWithNamespace?.toLowerCase();
  const source = contract.sources?.find((s) =>
    (s.project_id === undefined || s.project_id === project.projectId) &&
    (s.project === undefined || matches(s.project)));
  if (!source && !contract.project_ids?.includes(project.projectId) && !contract.projects?.some(matches))
    return null;
  return {
    service, contract, source,
    build: {
      job: source?.build?.job ?? 'build_and_attest',
      artifact_path: source?.build?.artifact_path ?? 'detent/build.json',
    },
    path_prefixes: source?.path_prefixes,
  };
}
export function servicesForProject(policy: Policy, project: ProjectRef): string[] {
  return Object.entries(policy.environments.services)
    .filter(([name, contract]) => matchBinding(name, contract, project))
    .map(([name]) => name).sort();
}
export function resolveServiceBinding(
  policy: Policy, project: ProjectRef, explicitService?: string,
): ResolvedServiceBinding | null {
  const services = policy.environments.services;
  if (explicitService === undefined) {
    const available = servicesForProject(policy, project);
    if (available.length !== 1) return null;
    explicitService = available[0];
  }
  if (!Object.hasOwn(services, explicitService)) throw Error('unknown_service');
  const binding = matchBinding(explicitService, services[explicitService], project);
  if (!binding) throw Error('service_project_denied');
  return binding;
}
export function requireServiceBinding(policy: Policy, project: ProjectRef, service: string): ResolvedServiceBinding {
  return resolveServiceBinding(policy, project, service)!;
}
export function prodTargetForService({ targets }: ServiceContract): string | undefined {
  if (targets.prod?.tier === 'prod') return 'prod';
  return Object.keys(targets).sort().find((name) => targets[name].tier === 'prod');
}
export function resolveLockDomain(service: string, targetEnv: string, target: TargetContract): string {
  return target.lock_domain ?? service + '/' + targetEnv;
}
export function sopTargetService(path: string, sop: Sop) {
  if (sop.mode === 'shadow' && sop.scope?.length) return sop.scope[0];
  const named = /^sop\/services\/([a-z][a-z0-9_-]{0,62})\.sop\.yml$/.exec(path)?.[1];
  if (named && sop.service && named !== sop.service) throw Error('sop_service_mismatch');
  return sop.service ?? named;
}
export function resolveEffectiveSop(root: string, service: string, policy = loadPolicy(root)): { path: string; sop: Sop } {
  const services = policy.environments.services;
  if (!Object.hasOwn(services, service)) throw Error('unknown_service');
  const local = 'sop/services/' + service + '.sop.yml';
  const path = services[service].sop ?? (lstatSync(join(root, local), { throwIfNoEntry: false })
    ? local : 'sop/blueprints/standard-cd.sop.yml');
  if (path.startsWith('sop/experiments/')) throw Error('experiment cannot be a live SOP');
  const sop = requireSop(path, { root, service });
  if (sop.service && sop.service !== service) throw Error('sop_service_mismatch');
  return { path, sop: { ...sop, service } };
}

export const sha = z.string().regex(/^[0-9a-f]{40}$/);
export const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const releaseRequest = z.strictObject({
  projectId: z.number().int().positive(),
  issueIid: z.number().int().positive(),
  speakerId: z.number().int().positive(),
  service: slug,
  target_env: slug,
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
  expires_at: z.iso.datetime({ offset: true }).optional(),
  job_id: z.number().int().positive(),
});
export type Evidence = z.infer<typeof evidence>;
export const dependencyReceipt = dependency.extend({
  git_sha: sha,
  artifact_digest: digest,
  job_id: z.int().positive(),
  url: z.url({ protocol: /^https?$/ }),
  verified_at: z.iso.datetime({ offset: true }),
  expires_at: z.iso.datetime({ offset: true }),
});
export type DependencyReceipt = z.infer<typeof dependencyReceipt>;
export function sortedDependencies<T extends z.infer<typeof dependency>>(items: T[]) {
  const byName = new Map(items.map((d) => [d.service + '/' + d.target_env, d]));
  return [...byName.keys()].sort().map((key) => byName.get(key)!);
}
export const migrationPath = /(?:^|\/)(?:migrations\/|db\/migrations\/)|\.sql$/i;
export interface ReleaseFacts {
  dependency_receipts?: DependencyReceipt[];
  irreversible_ddl?: string[];
  protected_sha: string;
  build: Evidence;
  staging: Evidence | null;
  pre_env_evidence?: Record<string, Evidence>;
  expected_prod_base_sha: string;
  target_baseline_sha?: string;
  changed_paths: string[];
  gitlab_freeze: boolean;
}
export interface Manifest extends ReleaseRequest {
  dependency_receipts?: DependencyReceipt[];
  target_tier: SecurityTier;
  lock_domain: string;
  target_baseline_sha: string;
  expected_prod_base_sha: string;
  evidence_expires_at: string;
  build: Evidence;
  staging: Evidence | null;
  pre_env_evidence?: Record<string, Evidence>;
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
  if (!config?.targets || !Object.hasOwn(config.targets, request.target_env) ||
      (sop.service && sop.service !== request.service))
    throw Error('target_denied');
  const destination = config.targets[request.target_env];
  const prod = destination.tier === 'prod';
  if (prod && facts.irreversible_ddl?.length) throw Error('irreversible_ddl_blocked');
  if (destination.assets.some((a) => config.deny_assets.includes(a))) throw Error('asset_denied');
  const build = evidence.parse(facts.build);
  const dependencies = sortedDependencies(destination.dependencies ?? []).map(({ service, target_env }) => {
    const matching = facts.dependency_receipts?.filter((r) => r?.service === service && r.target_env === target_env);
    const receipt = dependencyReceipt.safeParse(matching?.[0]);
    if (matching?.length !== 1 || !receipt.success) throw Error('dependency_unmet');
    if (Date.parse(receipt.data.verified_at) > now.getTime()) throw Error('evidence_expired');
    return receipt.data;
  });
  if (
    facts.protected_sha !== request.git_sha ||
    build.sha !== request.git_sha ||
    build.digest !== request.image_digest
  )
    throw Error('build_mismatch');
  let staging: Evidence | null = null;
  const proofs: Record<string, Evidence> = {};
  if (prod) {
    // The compatibility field can mirror a different pre-production target in a partial result.
    const legacy = Object.values(facts.pre_env_evidence ?? {}).some((ev) => ev.job_id === facts.staging?.job_id)
      ? null : facts.staging;
    for (const env of destination.requires) {
      const pre = config.targets[env].tier === 'pre_prod';
      const raw = facts.pre_env_evidence?.[env] ??
        (env === 'staging' || (destination.requires.length === 1 && pre) ? legacy : null);
      if (!raw) throw Error('missing_staging_evidence');
      const proof = evidence.parse(raw);
      if (proof.sha !== build.sha || proof.digest !== build.digest) throw Error('staging_mismatch');
      proofs[env] = proof;
      if (pre) staging ??= proof;
    }
  }
  const canary = stageForTier(sop, 'prod');
  const prerequisites = new Set(canary.needs);
  for (const id of prerequisites) {
    const parent = sop.stages.find((stage) => stage.id === id);
    if (!parent) throw Error('missing_prerequisite');
    for (const need of parent.needs) prerequisites.add(need);
  }
  const preceding = sop.stages.filter((stage) => prerequisites.has(stage.id));
  const ttls = preceding.filter((s) => stageTier(s) === 'pre_prod').map((s) => s.with.evidence_ttl);
  if (!ttls.length || ttls.some((ttl) => typeof ttl !== 'string')) throw Error('no_staging_ttl');
  if (destination.evidence_ttl) ttls.push(destination.evidence_ttl);
  for (const env of destination.requires) {
    const target = config.targets[env];
    if (target.tier === 'pre_prod' && target.evidence_ttl) ttls.push(target.evidence_ttl);
  }
  const ttlMs = Math.min(...ttls.map((ttl) => parseInt(String(ttl), 10))) * 3_600_000;
  const deadlines = (prod ? Object.values(proofs) : [build]).map((proof) => {
    const timestamp = Date.parse(proof.finished_at);
    if (!(timestamp <= now.getTime())) throw Error('evidence_expired');
    return Math.min(timestamp + ttlMs, proof.expires_at ? Date.parse(proof.expires_at) : Infinity);
  });
  const expiry = Math.min(...deadlines, ...dependencies.map((d) => Date.parse(d.expires_at)));
  if (!Number.isFinite(expiry) || expiry <= now.getTime()) throw Error('evidence_expired');
  const prodBaseline = sha.parse(facts.expected_prod_base_sha);
  const targetBaseline = sha.parse(facts.target_baseline_sha ?? facts.expected_prod_base_sha);
  if (prod && prodBaseline !== targetBaseline) throw Error('baseline_drift');
  const gates = preceding.filter((stage) => stage.uses === 'block/human_approval_gate');
  if (!gates.length) throw Error('invalid_sop');
  const matching = sop.risk_escalation.filter((rule) =>
    facts.changed_paths.some((path) => rule.when.diff_matches.some((glob) => matchesGlob(path, glob))),
  );
  const ddl = !!facts.irreversible_ddl?.length || facts.changed_paths.some((p) => migrationPath.test(p));
  const core = facts.changed_paths.some((p) => /(?:^|\/)src\/(payment|billing)\//.test(p));
  const freeze = facts.gitlab_freeze || freezeActive(sop, now);
  const flags = [
    ...(ddl ? ['ddl'] : []),
    ...(core ? ['core'] : []),
    ...(freeze ? ['freeze'] : []),
    ...(matching.length ? ['sop_path'] : []),
  ];
  const high = flags.length > 0 || sop.risk === 'high';
  const baseRoles = policy.approvers.environments[request.target_env] ??
    policy.approvers.tiers?.prod ?? policy.approvers.environments.prod;
  if (prod && !baseRoles?.length) throw Error('missing production roles');
  const roles = prod
    ? unique([
        ...baseRoles,
        ...(ddl ? ['dba', 'tech-lead'] : []),
        ...(core || freeze || sop.risk === 'high' ? ['tech-lead'] : []),
        ...matching.flatMap((r) => r.add_approvers.map((s) => s.slice(5))),
        ...(sop.break_glass ? ['on-call'] : []),
      ])
    : [];
  if (roles.some((r) => !Object.hasOwn(policy.approvers.roles, r))) throw Error('unknown_approver_role');
  const steps = canary.with.steps as number[];
  const constrained = matching.map((r) => r.override_rollout);
  if (high) constrained.push([5, 25, 100]);
  const overrideSteps = [...new Set(constrained.flat())].sort((a, b) => a - b);
  const dominates = overrideSteps.length >= steps.length && steps.every((b, i) => overrideSteps[i] <= b);
  const rollout = dominates ? overrideSteps : [...new Set([...steps, ...overrideSteps])].sort((a, b) => a - b);
  const thresholds = canary.with.auto_rollback_on as Manifest['auto_rollback_on'];
  return {
    ...request,
    linked_issues: unique(request.linked_issues),
    target_tier: destination.tier,
    lock_domain: resolveLockDomain(request.service, request.target_env, destination),
    expected_prod_base_sha: prodBaseline,
    target_baseline_sha: targetBaseline,
    ...(dependencies.length && { dependency_receipts: dependencies }),
    ...(prod && { pre_env_evidence: Object.fromEntries(Object.keys(proofs).sort().map((k) => [k, proofs[k]])) }),
    evidence_expires_at: new Date(expiry).toISOString(),
    build,
    staging,
    targets: unique(destination.assets),
    checks: destination.checks,
    risk_tier: high ? 'high' : 'normal',
    escalation_flags: flags,
    required_roles: roles,
    min_approvals: prod ? Math.max(
      ...gates.map((gate) => Number(gate.with.min_approvals)), high ? 2 : 1,
      ...matching.map((r) => r.min_approvals ?? 0),
    ) : 0,
    rollout: prod ? rollout : [100],
    bake_minutes: Math.max(Number(canary.with.bake_minutes), ...matching.map((r) => r.override_bake_minutes ?? 0)),
    auto_rollback_on: {
      error_rate_gt: Math.min(thresholds.error_rate_gt,
        ...matching.map((r) => r.override_auto_rollback_on?.error_rate_gt ?? Infinity)),
      p99_ms_gt: Math.min(thresholds.p99_ms_gt,
        ...matching.map((r) => r.override_auto_rollback_on?.p99_ms_gt ?? Infinity)),
    },
    rollback_sha: targetBaseline,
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
  if (facts.expected_prod_base_sha !== manifest.expected_prod_base_sha ||
    (facts.target_baseline_sha ?? facts.expected_prod_base_sha) !== manifest.target_baseline_sha)
    throw Error('baseline_drift');
  const request = releaseRequest.parse(
    Object.fromEntries(Object.keys(releaseRequest.shape).map((k) => [k, manifest[k as keyof Manifest]])),
  );
  const recomputed = createReleaseManifest(sop, policy, request, facts, now);
  if (manifestSha256(recomputed) !== approvedDigest) throw Error('release_facts_changed');
  if (manifest.target_tier !== 'prod') return;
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
export function stageForTier(sop: Sop, tier: SecurityTier) {
  const stage = sop.stages.find((s) => stageTier(s) === tier);
  if (!stage) throw Error('missing target stage');
  return stage;
}
export function stageForTarget(sop: Sop, targetEnv: string, policy?: Policy) {
  const tier = policy && sop.service
    ? policy.environments.services[sop.service]?.targets[targetEnv]?.tier
    : targetEnv === 'staging' ? 'pre_prod' : targetEnv;
  if (!tier) throw Error('target_denied');
  return stageForTier(sop, securityTier.parse(tier));
}

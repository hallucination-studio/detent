import { gitlabFreezeActive } from './freeze.js';
import { z } from 'zod';
import type { SecurityTier } from '../constitution/verify-sop-dag.js';
import { verifyPromotionReceipt, type PromotionReceipt } from './evidence.js';
import {
  sha, digest, requireServiceBinding, prodTargetForService, sortedDependencies, migrationPath,
  type DependencyReceipt, type TargetContract,
  type Evidence, type Policy, type ReleaseFacts, type ReleaseRequest, type ResolvedServiceBinding,
} from './release.js';

// This interface is also implemented by the bot's read-only GitLab client.
interface GitLabRead {
  api<T>(path: string): Promise<T>;
  list<T>(path: string): Promise<T[]>;
}
const segment = encodeURIComponent;
const jobSchema = z.object({
  id: z.number().int().positive(),
  name: z.string(),
  ref: z.string(),
  status: z.string(),
  web_url: z.url(),
  finished_at: z.string().nullable(),
  commit: z.object({ id: sha }),
  pipeline: z.object({ id: z.number().int().positive() }),
});
const attestation = z.object({ service: z.string(), git_sha: sha, image_digest: digest });
interface BaselineOptions {
  targetTier?: SecurityTier;
  prodTargetEnv?: string;
}
function deployments(projectId: number, name: string, successOnly = true) {
  return '/projects/' + projectId + '/deployments?environment=' + segment(name) +
    (successOnly ? '&status=success' : '') + '&order_by=id&sort=desc&per_page=1';
}
async function installedSha(gl: GitLabRead, projectId: number, ref: string, name: string) {
  const rows = await gl.api<{ sha: string; ref: string; environment: { name: string }; status: string }[]>(
    deployments(projectId, name),
  );
  if (!Array.isArray(rows)) throw Error('unverified_baseline');
  if (!rows.length) return undefined;
  const [row] = rows;
  if (row?.status !== 'success' || row.environment?.name !== name || row.ref !== ref ||
      !sha.safeParse(row.sha).success) throw Error('unverified_baseline');
  return row.sha;
}
function legacyTier(env: string): SecurityTier {
  return env === 'prod' ? 'prod' : env === 'dev' ? 'dev' : 'pre_prod';
}

export async function readBaselines(
  gl: GitLabRead, projectId: number, defaultBranch: string, service: string, targetEnv: string,
  fallbackSha: string, options: BaselineOptions = {},
) {
  const installed = (env: string) => installedSha(gl, projectId, defaultBranch, service + '/' + env);
  if ((options.targetTier ?? legacyTier(targetEnv)) === 'prod') {
    const baseline = await installed(targetEnv);
    if (!baseline) throw Error('unverified_baseline');
    return { expected_prod_base_sha: baseline, target_baseline_sha: baseline };
  }
  const prodEnv = options.prodTargetEnv ?? 'prod';
  const prod = prodEnv ? await installed(prodEnv) : undefined;
  const target = await installed(targetEnv) ?? sha.parse(fallbackSha);
  return { expected_prod_base_sha: prod ?? target, target_baseline_sha: target };
}

// Single-anchor callers need only the production lookup when it is present.
export async function readBaselineSha(
  gl: GitLabRead, projectId: number, defaultBranch: string, service: string, targetEnv: string,
  fallbackSha: string, options: BaselineOptions = {},
): Promise<string> {
  const prodEnv = options.prodTargetEnv ?? 'prod';
  if ((options.targetTier ?? legacyTier(targetEnv)) !== 'prod' && prodEnv) {
    const prod = await installedSha(gl, projectId, defaultBranch, service + '/' + prodEnv);
    if (prod) return prod;
  }
  return (await readBaselines(gl, projectId, defaultBranch, service, targetEnv, fallbackSha,
    { ...options, prodTargetEnv: '' })).expected_prod_base_sha;
}

interface ReceiptLookup {
  ciProjectId: number;
  sourceProjectId: number;
  sourceDefaultBranch: string;
  service: string;
  targetEnv: string;
  tier: SecurityTier;
  gitSha: string;
  artifactDigest: string;
  attestationKey?: string;
  now?: Date;
}

// Only an empty Detent deployment history permits legacy staging evidence.
async function latestReceipt(gl: GitLabRead, ciProjectId: number, name: string) {
  const rows = await gl.api<{
    status: string; environment: { name: string }; ref: string;
    deployable?: { id: number; status: string; ref: string; web_url: string };
  }[]>(deployments(ciProjectId, name, false));
  if (!Array.isArray(rows)) throw Error('invalid_deployment');
  if (!rows.length) return undefined;
  const [dep] = rows;
  const job = dep?.deployable;
  if (dep?.status !== 'success' || dep.environment?.name !== name ||
    !job || job.status !== 'success' || !z.int().positive().safeParse(job.id).success ||
    !z.url({ protocol: /^https?$/ }).safeParse(job.web_url).success) throw Error('invalid_deployment');
  const ci = '/projects/' + ciProjectId;
  const ref = (await gl.api<{ default_branch: string }>(ci))?.default_branch;
  if (!ref || dep.ref !== ref || job.ref !== ref) throw Error('invalid_deployment');
  const branch = await gl.api<{ protected: boolean }>(ci + '/repository/branches/' + segment(ref));
  if (branch?.protected !== true) throw Error('invalid_deployment');
  const raw = await gl.api<PromotionReceipt>(ci + '/jobs/' + job.id + '/artifacts/detent-evidence/receipt.json');
  return { job, raw };
}

function isTransientError(error: unknown): boolean {
  if (error instanceof TypeError || error instanceof DOMException) return true;
  if (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) return true;
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === 'number' && status !== 404;
}

export async function readDependencyReceipts(
  gl: GitLabRead, policy: Policy, ciProjectId: number | undefined,
  dependencies: NonNullable<TargetContract['dependencies']>,
  options: { attestationKey?: string; now?: Date } = {},
): Promise<DependencyReceipt[]> {
  const receipts: DependencyReceipt[] = [];
  for (const { service, target_env } of sortedDependencies(dependencies)) {
    const name = service + '/' + target_env;
    let live: string | undefined;
    let proof: DependencyReceipt;
    try {
      const target = policy.environments.services[service]?.targets?.[target_env];
      if (!ciProjectId || !z.int().positive().safeParse(ciProjectId).success || !target?.tier)
        throw Error('dependency_unmet');
      const latest = await latestReceipt(gl, ciProjectId, name);
      if (!latest?.raw) throw Error('dependency_unmet');
      const { job, raw } = latest;
      const receipt = verifyPromotionReceipt(raw, {
        sourceProjectId: raw.source_project_id, service, targetEnv: target_env, tier: target.tier,
        gitSha: raw.git_sha, artifactDigest: raw.artifact_digest, ciProjectId, jobId: job.id,
      }, { key: options.attestationKey, now: options.now });
      const projectId = receipt.source_project_id;
      const source = await gl.api<{ path_with_namespace: string; default_branch: string }>('/projects/' + projectId);
      if (!source?.default_branch) throw Error('dependency_unmet');
      requireServiceBinding(policy, { projectId, pathWithNamespace: source.path_with_namespace }, service);
      live = await installedSha(gl, projectId, source.default_branch, name);
      proof = {
        service, target_env, git_sha: receipt.git_sha, artifact_digest: receipt.artifact_digest,
        job_id: job.id, url: job.web_url, verified_at: receipt.verified_at, expires_at: receipt.expires_at,
      };
    } catch (cause) {
      if (isTransientError(cause)) throw cause;
      throw Error('dependency_unmet', { cause });
    }
    if (live !== proof.git_sha) throw Error('dependency_drifted');
    receipts.push(proof);
  }
  return receipts;
}

async function probePromotion(gl: GitLabRead, opts: ReceiptLookup): Promise<Evidence | null | undefined> {
  const { sourceProjectId, sourceDefaultBranch, ciProjectId, service, targetEnv } = opts;
  const name = service + '/' + targetEnv;
  try {
    const latest = await latestReceipt(gl, ciProjectId, name);
    if (!latest) return undefined;
    const { job, raw } = latest;
    const receipt = verifyPromotionReceipt(raw, { ...opts, jobId: job.id }, {
      key: opts.attestationKey, now: opts.now,
    });
    const current = await installedSha(gl, sourceProjectId, sourceDefaultBranch, name);
    if (current !== opts.gitSha) return null;
    return {
      sha: receipt.git_sha, digest: receipt.artifact_digest, green: true,
      job_id: job.id, url: job.web_url, finished_at: receipt.verified_at, expires_at: receipt.expires_at,
    };
  } catch {
    // Unavailable artifacts and rejected receipts both leave the prerequisite unverified.
    return null;
  }
}
export async function readPromotionReceipt(gl: GitLabRead, options: ReceiptLookup): Promise<Evidence | null> {
  return await probePromotion(gl, options) ?? null;
}

type PreEnv = { env: string; tier: SecurityTier };
export async function readCommitEvidence(
  gl: GitLabRead, projectId: number, ref: string, service: string, gitSha: string, needPreEnv: boolean,
  options: {
    build?: ResolvedServiceBinding['build'];
    ciProjectId?: number;
    requiredPreEnvs?: PreEnv[];
    attestationKey?: string;
    now?: Date;
  } = {},
): Promise<{ build: Evidence | null; staging: Evidence | null; pre_env_evidence: Record<string, Evidence> }> {
  const prefix = '/projects/' + projectId;
  const buildJob = options.build?.job ?? 'build_and_attest';
  const buildPath = options.build?.artifact_path ?? 'detent/build.json';
  const preEnvs: PreEnv[] = options.requiredPreEnvs ?? (needPreEnv ? [{ env: 'staging', tier: 'pre_prod' }] : []);
  const legacy = (!needPreEnv && !preEnvs.length) || preEnvs.some(({ env }) => env === 'staging');
  const pipelines = await gl.list<{ id: number; sha: string; ref: string; source: string }>(
    prefix + '/pipelines?sha=' + gitSha + '&ref=' + segment(ref),
  );
  let build: Evidence | null = null;
  let staging: Evidence | null = null;
  const pre_env_evidence: Record<string, Evidence> = {};
  type Job = z.infer<typeof jobSchema>;
  const smokeJobs: Job[] = [];
  async function artifact(job: Job, path: string): Promise<Evidence | null> {
    const raw = await gl.api(prefix + '/jobs/' + job.id + '/artifacts/' + path);
    const proof = attestation.parse(raw);
    if (proof.service !== service || proof.git_sha !== gitSha) return null;
    if (job.name !== buildJob &&
        !z.object({ green: z.literal(true), environment: z.literal('staging') }).safeParse(raw).success)
      return null;
    return {
      sha: proof.git_sha, digest: proof.image_digest, green: true,
      job_id: job.id, url: job.web_url, finished_at: job.finished_at!,
    };
  }
  let checked = false;
  let allowLegacy = legacy;
  for (const pipeline of pipelines) {
    if (pipeline.sha !== gitSha || pipeline.ref !== ref ||
      !['push', 'web', 'api', 'pipeline', 'parent_pipeline', 'schedule'].includes(pipeline.source))
      continue;
    const jobs = z.array(jobSchema)
      .parse(await gl.list(prefix + '/pipelines/' + pipeline.id + '/jobs?scope%5B%5D=success'));
    for (const job of jobs) {
      if (job.status !== 'success' || job.ref !== ref || job.commit.id !== gitSha ||
          job.pipeline.id !== pipeline.id || !job.finished_at) continue;
      if (job.name === buildJob && !build) build = await artifact(job, buildPath);
      else if (legacy && job.name === 'staging_verify' && job.name !== buildJob) smokeJobs.push(job);
    }
    if (!build) continue;
    if (!checked && options.ciProjectId) {
      for (const { env, tier } of preEnvs) {
        const receipt = await probePromotion(gl, {
          sourceProjectId: projectId, sourceDefaultBranch: ref, service, targetEnv: env, tier,
          gitSha, artifactDigest: build.digest, ciProjectId: options.ciProjectId,
          attestationKey: options.attestationKey, now: options.now,
        });
        if (env === 'staging') allowLegacy = receipt === undefined;
        if (receipt) pre_env_evidence[env] = receipt;
      }
      checked = true;
    }
    if (!allowLegacy) break;
    for (const job of smokeJobs.splice(0)) {
      const smoke = await artifact(job, 'detent/staging.json');
      if (smoke?.digest === build.digest) {
        pre_env_evidence.staging = smoke;
        break;
      }
    }
    if (pre_env_evidence.staging || !preEnvs.length) break;
  }
  for (const { env, tier } of preEnvs)
    if (tier === 'pre_prod' && pre_env_evidence[env]) staging ??= pre_env_evidence[env];
  staging ??= pre_env_evidence.staging ?? null;
  return { build, staging, pre_env_evidence };
}

function inScope(path: string, prefixes?: string[]) {
  return !prefixes?.length || prefixes.some((p) => path === p || path.startsWith(p.endsWith('/') ? p : p + '/'));
}

const ident = /(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|[a-zA-Z_][\w$.]*)/.source;
const alterTable = /\bALTER\s+TABLE\b[^;]*\b/.source;
const nonColumnDrop = 'CONSTRAINT|INDEX|KEY|PRIMARY|FOREIGN|UNIQUE|CHECK|DEFAULT|NOT\\s+NULL|' +
  'TRIGGER|RULE|POLICY|PARTITION|EXPRESSION|IDENTITY|GENERATED|STATISTICS|STORAGE';
const contractDdl: [string, RegExp][] = [
  ['DROP TABLE', /\bDROP\s+TABLE\b/i],
  ['DROP COLUMN', new RegExp(
    String.raw`\bDROP\s+COLUMN\b|${alterTable}DROP\s+(?:IF\s+EXISTS\s+)?(?!(?:${nonColumnDrop})\b)${ident}`, 'i')],
  ['TRUNCATE', new RegExp(String.raw`\bTRUNCATE\s+(?:TABLE\s+)?${ident}`, 'i')],
  ['ALTER TYPE', new RegExp(
    String.raw`\bALTER\s+(?:COLUMN\s+)?${ident}\s+(?:SET\s+DATA\s+)?TYPE\b|` +
    String.raw`${alterTable}(?:MODIFY|CHANGE)\s+(?:COLUMN\s+)?${ident}`, 'i')],
  ['RENAME COLUMN', new RegExp(
    String.raw`\bRENAME\s+COLUMN\b|${alterTable}RENAME\s+(?!(?:TO|CONSTRAINT|INDEX)\b)${ident}\s+TO\b`, 'i')],
  ['RENAME TABLE', /\bRENAME\s+TABLE\b|\bALTER\s+TABLE\b[^;]*\bRENAME\s+TO\b/i],
];
export function detectIrreversibleDdl(
  diffs: Array<{ old_path?: string; new_path?: string; diff?: string }>, prefixes?: string[],
): string[] {
  const findings = new Set<string>();
  for (const file of diffs) {
    const path = [file.new_path, file.old_path].find((p) => p && migrationPath.test(p) && inScope(p, prefixes));
    if (!path || !file.diff) continue;
    // A migration script can carry the executable SQL inside a host-language string.
    const ignored = /\.sql$/i.test(path) ? /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'/g : /--[^\n]*|\/\*[\s\S]*?\*\//g;
    const added = file.diff.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++'))
      .map((line) => line.slice(1)).join('\n').replace(ignored, ' ')
      .replace(/\s+/g, ' ');
    for (const statement of added.split(';')) {
      for (const [label, pattern] of contractDdl)
        if (pattern.test(statement)) findings.add(path + ': ' + label);
    }
  }
  return [...findings].sort();
}

export async function readReleaseFacts(
  gl: GitLabRead,
  request: Omit<ReleaseRequest, 'image_digest'> & { image_digest?: string },
  gitlabFreeze = false,
  options: { policy?: Policy; ciProjectId?: number; attestationKey?: string; now?: Date } = {},
): Promise<ReleaseFacts> {
  const prefix = '/projects/' + request.projectId;
  const project = await gl.api<{ id: number; default_branch: string; path_with_namespace?: string }>(prefix);
  const binding = options.policy && requireServiceBinding(options.policy, {
    projectId: request.projectId, pathWithNamespace: project.path_with_namespace,
  }, request.service);
  const target = binding?.contract.targets[request.target_env];
  if (binding && !target?.tier) throw Error('target_denied');
  const targetTier = target?.tier ?? legacyTier(request.target_env);
  const requiredPreEnvs = targetTier === 'prod' && binding
    ? target!.requires.map((env) => ({ env, tier: binding.contract.targets[env].tier })) : undefined;
  const ref = project.default_branch;
  const branch = await gl.api<{ protected: boolean; commit: { id: string } }>(
    prefix + '/repository/branches/' + segment(ref),
  );
  if (branch.protected !== true) throw Error('unprotected_default_branch');
  const baseQuery = new URLSearchParams();
  baseQuery.append('refs[]', request.git_sha);
  baseQuery.append('refs[]', sha.parse(branch.commit.id));
  const base = await gl.api<{ id: string }>(prefix + '/repository/merge_base?' + baseQuery);
  if (base.id !== request.git_sha) throw Error('commit_outside_default_branch');
  const { build, staging, pre_env_evidence } = await readCommitEvidence(
    gl, request.projectId, ref, request.service, request.git_sha, targetTier === 'prod',
    { build: binding?.build, requiredPreEnvs, ciProjectId: options.ciProjectId,
      attestationKey: options.attestationKey, now: options.now },
  );
  if (!build) throw Error('missing_build');
  const baselines = await readBaselines(
    gl, request.projectId, ref, request.service, request.target_env, request.git_sha,
    { targetTier, prodTargetEnv: binding && prodTargetForService(binding.contract) },
  );
  const installedSha = baselines.expected_prod_base_sha;
  const comparison = await gl.api<{
    diffs: { old_path: string; new_path: string; diff?: string; too_large?: boolean; collapsed?: boolean }[];
    compare_timeout?: boolean;
    compare_same_ref?: boolean;
    commits?: unknown[];
    overflow?: boolean;
  }>(prefix + '/repository/compare?from=' + installedSha + '&to=' + request.git_sha + '&straight=true');
  const prefixes = binding?.path_prefixes;
  if (comparison.compare_timeout || comparison.overflow || !Array.isArray(comparison.diffs) ||
      comparison.diffs.length >= 1000 || comparison.diffs.some((diff) => diff.too_large === true ||
        (diff.collapsed === true && [diff.old_path, diff.new_path].some((p) => p && migrationPath.test(p) && inScope(p, prefixes)))) ||
      (installedSha !== request.git_sha && comparison.compare_same_ref !== true &&
       !comparison.diffs.length && Array.isArray(comparison.commits) && comparison.commits.length > 0))
    throw Error('incomplete_git_diff');
  const paths = comparison.diffs.flatMap((diff) => [diff.old_path, diff.new_path])
    .filter((path) => path && inScope(path, prefixes));
  const irreversible_ddl = detectIrreversibleDdl(comparison.diffs, prefixes);
  const dependencies = target?.dependencies;
  const dependency_receipts = dependencies?.length
    ? await readDependencyReceipts(gl, options.policy!, options.ciProjectId, dependencies, options) : undefined;
  return {
    ...(dependency_receipts && { dependency_receipts }),
    ...(irreversible_ddl.length && { irreversible_ddl }),
    protected_sha: request.git_sha,
    build,
    staging,
    ...(Object.keys(pre_env_evidence).length && { pre_env_evidence }),
    ...baselines,
    changed_paths: [...new Set(paths)].sort(),
    gitlab_freeze: gitlabFreeze || gitlabFreezeActive(await gl.list(prefix + '/freeze_periods')),
  };
}

import { gitlabFreezeActive } from './freeze.js';
import { z } from 'zod';
import type { SecurityTier } from '../constitution/verify-sop-dag.js';
import { verifyPromotionReceipt } from './evidence.js';
import {
  sha, digest, requireServiceBinding, prodTargetForService,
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
function deployments(projectId: number, name: string) {
  return '/projects/' + projectId + '/deployments?environment=' + segment(name) +
    '&status=success&order_by=id&sort=desc&per_page=1';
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

// Only an absent deployment permits legacy staging evidence. An invalid one vetoes promotion.
async function probePromotion(gl: GitLabRead, opts: ReceiptLookup): Promise<Evidence | null | undefined> {
  const { sourceProjectId, sourceDefaultBranch, ciProjectId, service, targetEnv } = opts;
  const name = service + '/' + targetEnv;
  try {
    const current = await installedSha(gl, sourceProjectId, sourceDefaultBranch, name);
    if (!current) return undefined;
    if (current !== opts.gitSha) return null;
    const ci = '/projects/' + ciProjectId;
    const { default_branch: ref } = await gl.api<{ default_branch: string }>(ci);
    if (!ref || (await gl.api<{ protected: boolean }>(ci + '/repository/branches/' + segment(ref))).protected !== true)
      return null;
    // A newer unsuccessful deployment vetoes both older receipts and legacy evidence.
    const rows = await gl.api<{
      status: string; environment: { name: string }; ref: string;
      deployable?: { id: number; status: string; ref: string; web_url: string };
    }[]>(ci + '/deployments?environment=' + segment(name) + '&order_by=id&sort=desc&per_page=1');
    if (Array.isArray(rows) && !rows.length) return undefined;
    const [dep] = rows;
    const job = dep?.deployable;
    if (dep?.status !== 'success' || dep.environment?.name !== name || dep.ref !== ref ||
      !job || job.status !== 'success' || job.ref !== ref || !z.int().positive().safeParse(job.id).success ||
      !z.url().safeParse(job.web_url).success) return null;
    const raw = await gl.api(ci + '/jobs/' + job.id + '/artifacts/detent-evidence/receipt.json');
    const receipt = verifyPromotionReceipt(raw, { ...opts, jobId: job.id }, {
      key: opts.attestationKey, now: opts.now,
    });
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
) {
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
    diffs: { old_path: string; new_path: string; too_large?: boolean }[];
    compare_timeout?: boolean;
    compare_same_ref?: boolean;
    commits?: unknown[];
    overflow?: boolean;
  }>(prefix + '/repository/compare?from=' + installedSha + '&to=' + request.git_sha + '&straight=true');
  if (comparison.compare_timeout || comparison.overflow || !Array.isArray(comparison.diffs) ||
      comparison.diffs.length >= 1000 || comparison.diffs.some((diff) => diff.too_large === true) ||
      (installedSha !== request.git_sha && comparison.compare_same_ref !== true &&
       !comparison.diffs.length && Array.isArray(comparison.commits) && comparison.commits.length > 0))
    throw Error('incomplete_git_diff');
  const prefixes = binding?.path_prefixes;
  const paths = comparison.diffs.flatMap((diff) => [diff.old_path, diff.new_path]).filter((path) =>
    path && (!prefixes?.length || prefixes.some((p) => path === p || path.startsWith(p.endsWith('/') ? p : p + '/'))));
  return {
    protected_sha: request.git_sha,
    build,
    staging,
    ...(Object.keys(pre_env_evidence).length && { pre_env_evidence }),
    ...baselines,
    changed_paths: [...new Set(paths)].sort(),
    gitlab_freeze: gitlabFreeze || gitlabFreezeActive(await gl.list(prefix + '/freeze_periods')),
  };
}

import { gitlabFreezeActive } from './freeze.js';
import { z } from 'zod';
import { sha, digest, type Evidence, type ReleaseFacts, type ReleaseRequest } from './release.js';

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
export async function readBaselineSha(
  gl: GitLabRead,
  projectId: number,
  defaultBranch: string,
  service: string,
  targetEnv: 'dev' | 'staging' | 'prod',
  fallbackSha: string,
): Promise<string> {
  async function installedSha(env: string) {
    const name = service + '/' + env;
    const rows = await gl.api<{ sha: string; ref: string; environment: { name: string }; status: string }[]>(
      `/projects/${projectId}/deployments?environment=${segment(name)}&status=success&order_by=id&sort=desc&per_page=1`,
    );
    const [installed] = rows;
    if (installed?.status === 'success' && installed.environment?.name === name && installed.ref === defaultBranch)
      return sha.parse(installed.sha);
    if (rows.length) throw Error('unverified_baseline');
  }
  const prod = await installedSha('prod');
  if (prod) return prod;
  if (targetEnv === 'prod') throw Error('unverified_baseline');
  return await installedSha(targetEnv) ?? sha.parse(fallbackSha);
}

export async function readCommitEvidence(
  gl: GitLabRead,
  projectId: number,
  ref: string,
  service: string,
  gitSha: string,
  needStaging: boolean,
): Promise<{ build: Evidence | null; staging: Evidence | null }> {
  const prefix = '/projects/' + projectId;
  const pipelines = await gl.list<{ id: number; sha: string; ref: string; source: string }>(
    prefix + '/pipelines?sha=' + gitSha + '&ref=' + segment(ref),
  );
  let build: Evidence | null = null;
  let staging: Evidence | null = null;
  for (const pipeline of pipelines) {
    if (
      pipeline.sha !== gitSha ||
      pipeline.ref !== ref ||
      !['push', 'web', 'api', 'pipeline', 'parent_pipeline', 'schedule'].includes(pipeline.source)
    )
      continue;
    const jobs = z
      .array(jobSchema)
      .parse(await gl.list(prefix + '/pipelines/' + pipeline.id + '/jobs?scope%5B%5D=success'));
    for (const job of jobs) {
      if (
        job.status !== 'success' ||
        job.ref !== ref ||
        job.commit.id !== gitSha ||
        job.pipeline.id !== pipeline.id ||
        !job.finished_at
      )
        continue;
      const kind =
        job.name === 'build_and_attest' ? 'build' : job.name === 'staging_verify' ? 'staging' : null;
      if (!kind) continue;
      const raw = await gl.api(prefix + '/jobs/' + job.id + '/artifacts/detent/' + kind + '.json');
      const proof = attestation.parse(raw);
      if (proof.service !== service || proof.git_sha !== gitSha) continue;
      if (kind === 'staging') {
        const smoke = z.object({ green: z.literal(true), environment: z.literal('staging') }).parse(raw);
        if (!smoke.green) continue;
      }
      const item: Evidence = {
        sha: proof.git_sha,
        digest: proof.image_digest,
        green: true,
        job_id: job.id,
        url: job.web_url,
        finished_at: job.finished_at,
      };
      if (kind === 'build' && !build) build = item;
      if (kind === 'staging' && !staging) staging = item;
    }
    if (build && (staging || !needStaging)) break;
  }
  return { build, staging };
}

export async function readReleaseFacts(
  gl: GitLabRead,
  request: Omit<ReleaseRequest, 'image_digest'> & { image_digest?: string },
  gitlabFreeze = false,
): Promise<ReleaseFacts> {
  const prefix = '/projects/' + request.projectId;
  const project = await gl.api<{ default_branch: string }>(prefix);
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
  const { build, staging } = await readCommitEvidence(
    gl, request.projectId, ref, request.service, request.git_sha, request.target_env === 'prod',
  );
  if (!build) throw Error('missing_build');
  const installedSha = await readBaselineSha(
    gl, request.projectId, ref, request.service, request.target_env, request.git_sha,
  );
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
  const paths = comparison.diffs.flatMap((diff) => [diff.old_path, diff.new_path]).filter(Boolean);
  return {
    protected_sha: request.git_sha,
    build,
    staging,
    expected_prod_base_sha: installedSha,
    changed_paths: [...new Set(paths)].sort(),
    gitlab_freeze: gitlabFreeze || gitlabFreezeActive(await gl.list(prefix + '/freeze_periods')),
  };
}

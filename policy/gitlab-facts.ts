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
export async function readReleaseFacts(
  gl: GitLabRead,
  request: ReleaseRequest,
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
  const pipelines = await gl.list<{ id: number; sha: string; ref: string; source: string }>(
    prefix + '/pipelines?sha=' + request.git_sha + '&ref=' + segment(ref),
  );
  let build: Evidence | null = null;
  let staging: Evidence | null = null;
  for (const pipeline of pipelines) {
    if (
      pipeline.sha !== request.git_sha ||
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
        job.commit.id !== request.git_sha ||
        job.pipeline.id !== pipeline.id ||
        !job.finished_at
      )
        continue;
      const kind =
        job.name === 'build_and_attest' ? 'build' : job.name === 'staging_verify' ? 'staging' : null;
      if (!kind) continue;
      const raw = await gl.api(prefix + '/jobs/' + job.id + '/artifacts/detent/' + kind + '.json');
      const proof = attestation.parse(raw);
      if (proof.service !== request.service || proof.git_sha !== request.git_sha) continue;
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
    if (build && (staging || request.target_env !== 'prod')) break;
  }
  if (!build) throw Error('missing_build');
  const deployments = await gl.api<
    { sha: string; ref: string; environment: { name: string }; status: string }[]
  >(
    prefix +
      '/deployments?environment=' +
      segment(request.service + '/prod') +
      '&status=success&order_by=id&sort=desc&per_page=1',
  );
  const installed = deployments[0];
  if (
    !installed ||
    installed.status !== 'success' ||
    installed.environment.name !== request.service + '/prod' ||
    installed.ref !== ref
  )
    throw Error('unverified_baseline');
  const installedSha = sha.parse(installed.sha);
  // GitLab's compare diffs can be truncated. Comparing both complete immutable Git trees
  // includes deletions, old rename paths, executable bits and submodule revisions.
  async function tree(refSha: string) {
    const rows = await gl.list<{ path: string; id: string; type: string; mode: string }>(
      prefix + '/repository/tree?recursive=true&ref=' + refSha,
    );
    return new Map(rows.filter((r) => r.type !== 'tree').map((row) => [row.path, row.mode + ':' + row.id]));
  }
  const [oldTree, newTree, comparison] = await Promise.all([
    tree(installedSha),
    tree(request.git_sha),
    gl.api<{ diffs: { old_path: string; new_path: string }[]; compare_timeout: boolean }>(
      prefix + '/repository/compare?from=' + installedSha + '&to=' + request.git_sha + '&straight=true',
    ),
  ]);
  if (comparison.compare_timeout || !Array.isArray(comparison.diffs)) throw Error('incomplete_git_diff');
  const paths = [...new Set([...oldTree.keys(), ...newTree.keys()])]
    .filter((p) => oldTree.get(p) !== newTree.get(p))
    .sort();
  return {
    protected_sha: request.git_sha,
    build,
    staging,
    expected_prod_base_sha: installedSha,
    changed_paths: [
      ...new Set([...paths, ...comparison.diffs.flatMap((d) => [d.old_path, d.new_path])]),
    ].sort(),
    gitlab_freeze: gitlabFreeze || gitlabFreezeActive(await gl.list(prefix + '/freeze_periods')),
  };
}

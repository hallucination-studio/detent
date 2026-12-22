import { allowedDiff, blocked, branch, branchPrefix, common, compare, get, headers, matches, path,
  prNumber, pull, sameRepo, sha, trailers, unknown, workflow } from './adapter.mjs';

export const meta = {
  ...common, id: 'github.merge-pr', effect: 'write',
  input: { prNumber, expectedHeadSha: 'git-commit', expectedBaseSha: 'git-commit',
    runId: { type: 'integer', min: 1, required: false } },
  output: { mergeCommitSha: 'git-commit', headSha: 'git-commit', baseSha: 'git-commit' },
};

export function reads({ resource, input }) {
  return [pull(resource), compare(resource, input.expectedBaseSha, input.expectedHeadSha),
    get(resource, 'checks', 'check_runs', '/commits/{input.expectedHeadSha}/check-runs',
      { query: { filter: 'latest', per_page: 100 } }),
    ...(input.runId ? [workflow(resource)] : []),
    branch(resource, 'base', resource.targetBranch)];
}

export function plan({ resource, input, reads: { pr, base, diff, checks, run } }) {
  const { prNumber, expectedHeadSha: headSha, expectedBaseSha: baseSha, runId } = input;
  if (!sha(headSha) || !sha(baseSha) || !sameRepo(resource, pr) || pr.number !== prNumber ||
      pr.state !== 'open' || pr.draft !== false || pr.mergeable !== true || !branchPrefix(resource, pr.head.ref) ||
      pr.head.sha !== headSha || pr.base.sha !== baseSha || pr.base.ref !== resource.targetBranch ||
      base?.name !== resource.targetBranch || base.commit?.sha !== baseSha ||
      !allowedDiff(resource, diff, baseSha) || pr.changed_files !== diff.files.length) return blocked;
  const jobs = checks?.check_runs;
  if (!Array.isArray(jobs) || !jobs.length || jobs.length !== checks.total_count ||
      !jobs.every(job => job.head_sha === headSha && job.status === 'completed' && job.conclusion === 'success') ||
      !(resource.requiredChecks ?? []).every(name => jobs.some(job => job.name === name)) ||
      runId && (run?.id !== runId || run.head_sha !== headSha || run.head_branch !== pr.head.ref ||
        run.status !== 'completed' || run.conclusion !== 'success')) return blocked;
  const state = { prNumber, head: pr.head.ref, base: pr.base.ref, headSha, baseSha, runId };
  return { version: headSha + ':' + baseSha, state, payload: state, delegateReady: false };
}

export const render = ({ resource, state, meta }) => [{
  operation: 'merge_pr', method: 'PUT', path: path(resource) + '/pulls/{input.prNumber}/merge', headers,
  json: { sha: state.headSha, merge_method: 'merge', commit_message: trailers(meta) },
}];

export function reconcileReads({ resource, reads }) {
  if (!reads.pr) return [pull(resource)];
  return reads.pr.merged && sha(reads.pr.merge_commit_sha)
    ? [get(resource, 'commit', 'commit', '/commits/{read.pr.merge_commit_sha}')] : [];
}

export function reconcile({ resource, reads: { pr, commit }, state, meta }) {
  if (!sameRepo(resource, pr) || pr.number !== state.prNumber || pr.merged !== true ||
      pr.head.ref !== state.head || pr.head.sha !== state.headSha || pr.base.ref !== state.base ||
      !sha(pr.merge_commit_sha) || commit?.sha !== pr.merge_commit_sha || commit.parents?.length !== 2 ||
      commit.parents[0].sha !== state.baseSha || commit.parents[1].sha !== state.headSha ||
      !matches(commit.commit?.message, meta)) return unknown;
  return { state: 'applied', output: { mergeCommitSha: commit.sha, headSha: state.headSha, baseSha: state.baseSha } };
}

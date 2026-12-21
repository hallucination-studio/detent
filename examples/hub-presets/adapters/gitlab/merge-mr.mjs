export const meta = {
  id: 'gitlab.merge-mr',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  effect: 'write',
  carrier: 'http',
  input: {
    mrIid: { type: 'integer', min: 1 },
    expectedSourceSha: { type: 'git-commit', required: false },
    expectedTargetSha: { type: 'git-commit', required: false },
    removeSourceBranch: { type: 'boolean', default: false }
  },
  output: {
    mergeCommitSha: 'git-commit',
    firstParentSha: 'git-commit',
    sourceSha: 'git-commit',
    targetSha: 'git-commit'
  }
};

export { planMergeMr as plan, reconcileMergeMr as reconcile } from './adapter.mjs';

const mr = { id: 'mr', operation: 'merge_request', path: '/projects/{resource.projectId}/merge_requests/{input.mrIid}' };
const source = { id: 'source', operation: 'branch', path: '/projects/{resource.projectId}/repository/branches/{read.mr.source_branch}' };
const target = { id: 'target', operation: 'branch', path: '/projects/{resource.projectId}/repository/branches/{read.mr.target_branch}' };

export function reads({ reads }) {
  if (!reads.mr) return [mr, source, target, { id: 'diff', operation: 'mr_changes', path: mr.path + '/changes' }];
  if (!reads.pipelines) return [{ id: 'pipelines', operation: 'pipelines', path: '/projects/{resource.projectId}/pipelines',
    query: { sha: reads.source.commit.id, ref: reads.mr.source_branch, per_page: 1, page: 1 } }];
  if (reads.lastTarget) return [];
  const path = '/projects/{resource.projectId}/pipelines/{read.pipelines.0.id}';
  const jobs = reads.pipelines[0]?.id == null ? [] : [
    { id: 'jobs', operation: 'pipeline_jobs', path: path + '/jobs', paginate: { maxPages: 10 } },
    { id: 'bridges', operation: 'pipeline_bridges', path: path + '/bridges', paginate: { maxPages: 10 }, optional: true },
  ];
  return [...jobs, { ...source, id: 'lastSource' }, { ...target, id: 'lastTarget' }];
}

export const render = ({ input, state }) => [{ method: 'PUT', operation: 'merge_mr', path: mr.path + '/merge',
  json: { sha: state.sourceSha, should_remove_source_branch: input.removeSourceBranch } }];

export function reconcileReads({ reads }) {
  if (!reads.mr) return [mr];
  return reads.mr.merge_commit_sha ? [{ id: 'commit', operation: 'commit',
    path: '/projects/{resource.projectId}/repository/commits/{read.mr.merge_commit_sha}' }] : [];
}

export const meta = {
  id: 'gitlab.merge-requests',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: {
    state: { type: 'string', required: false, enum: [ 'opened', 'merged', 'closed', 'all' ] },
    sourceBranch: { type: 'git-ref', required: false },
    targetBranch: { type: 'git-ref', required: false }
  }
};

export const reads = ({ input }) => [
  {
    id: 'result',
    operation: 'merge_requests',
    path: '/projects/{resource.projectId}/merge_requests',
    query: {
      state: input.state,
      source_branch: input.sourceBranch,
      target_branch: input.targetBranch
    },
    paginate: { maxPages: 10 }
  }
];

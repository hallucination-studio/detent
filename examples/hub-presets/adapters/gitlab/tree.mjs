export const meta = {
  id: 'gitlab.tree',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: {
    ref: { type: 'git-ref', required: false },
    path: { type: 'repo-path', required: false },
    recursive: { type: 'boolean', required: false }
  }
};

export const reads = ({ input }) => [
  {
    id: 'result',
    operation: 'tree',
    path: '/projects/{resource.projectId}/repository/tree',
    query: { ref: input.ref, path: input.path, recursive: input.recursive },
    paginate: { maxPages: 10 }
  }
];

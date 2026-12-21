export const meta = {
  id: 'gitlab.branches',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: { search: { type: 'string', required: false } }
};

export const reads = ({ input }) => [
  {
    id: 'result',
    operation: 'branches',
    path: '/projects/{resource.projectId}/repository/branches',
    query: { search: input.search },
    paginate: { maxPages: 10 }
  }
];

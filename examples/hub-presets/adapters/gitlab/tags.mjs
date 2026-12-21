export const meta = {
  id: 'gitlab.tags',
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
    operation: 'tags',
    path: '/projects/{resource.projectId}/repository/tags',
    query: { search: input.search },
    paginate: { maxPages: 10 }
  }
];

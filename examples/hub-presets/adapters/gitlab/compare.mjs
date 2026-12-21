export const meta = {
  id: 'gitlab.compare',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: { from: 'git-ref', to: 'git-ref', straight: { type: 'boolean', required: false } }
};

export const reads = ({ input }) => [
  {
    id: 'result',
    operation: 'compare',
    path: '/projects/{resource.projectId}/repository/compare',
    query: { from: input.from, to: input.to, straight: input.straight }
  }
];

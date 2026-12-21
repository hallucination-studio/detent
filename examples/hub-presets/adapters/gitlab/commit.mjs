export const meta = {
  id: 'gitlab.commit',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: { ref: 'git-ref' }
};

export const reads = () => [
  {
    id: 'result',
    operation: 'commit',
    path: '/projects/{resource.projectId}/repository/commits/{input.ref}'
  }
];

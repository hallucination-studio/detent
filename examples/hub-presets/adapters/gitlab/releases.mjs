export const meta = {
  id: 'gitlab.releases',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read'
};

export const reads = () => [
  {
    id: 'result',
    operation: 'releases',
    path: '/projects/{resource.projectId}/releases',
    paginate: { maxPages: 10 }
  }
];

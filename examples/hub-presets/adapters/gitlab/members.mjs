export const meta = {
  id: 'gitlab.members',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read'
};

export const reads = () => [
  {
    id: 'result',
    operation: 'members',
    path: '/projects/{resource.projectId}/members/all',
    paginate: { maxPages: 10 }
  }
];

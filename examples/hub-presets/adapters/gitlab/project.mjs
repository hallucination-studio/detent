export const meta = {
  id: 'gitlab.project',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read'
};

export const reads = () => [ { id: 'result', operation: 'project', path: '/projects/{resource.projectId}' } ];

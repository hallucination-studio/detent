export const meta = {
  id: 'gitlab.hooks',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read'
};

export { transformHooks as transform } from './adapter.mjs';

export const reads = () => [
  {
    id: 'result',
    operation: 'hooks',
    path: '/projects/{resource.projectId}/hooks',
    paginate: { maxPages: 10 }
  }
];

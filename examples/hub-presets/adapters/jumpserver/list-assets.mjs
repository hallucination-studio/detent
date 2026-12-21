export const meta = {
  id: 'jumpserver.list-assets',
  version: 1,
  binding: 'jumpserver',
  resourceType: 'jms_env',
  effect: 'read',
  carrier: 'http'
};

export { filterAssets as transform } from './adapter.mjs';

export const reads = () => [
  {
    id: 'assets',
    operation: 'list_assets',
    path: '/api/v1/perms/users/self/assets/',
    query: { limit: 100 },
    paginate: { mode: 'cursor', maxPages: 10, itemsPath: '/results', nextCursorPath: '/next' }
  }
];

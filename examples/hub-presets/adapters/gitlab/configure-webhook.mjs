export const meta = {
  id: 'gitlab.configure-webhook',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  effect: 'write',
  carrier: 'pipeline'
};

export { planConfigureWebhook as plan, reconcileWebhook as reconcile } from './adapter.mjs';

export const reads = () => [{ id: 'hooks', operation: 'hooks', path: '/projects/{resource.projectId}/hooks',
  paginate: { maxPages: 10 } }];
export const reconcileReads = reads;

export function render({ state }) {
  const update = state.hookId != null;
  return [{ id: update ? 'update' : 'create', method: update ? 'PUT' : 'POST', operation: update ? 'update_hook' : 'create_hook',
    path: '/projects/{resource.projectId}/hooks' + (update ? '/{param.hookId}' : ''),
    json: state.events, secretInjections: { '/token': 'webhookSecret' } }];
}

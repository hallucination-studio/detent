export const meta = {
  id: 'argocd.application-sync',
  version: 1,
  binding: 'argocd',
  resourceType: 'argocd_app',
  effect: 'write',
  carrier: 'http',
  freshness: { sampleTimePath: '/status/reconciledAt', maxStalenessSeconds: 120 },
  input: { revision: 'git-commit', prune: { type: 'boolean', required: false, default: false } },
  output: { syncedRevision: 'git-commit', healthStatus: 'string', reconciledAt: 'string' },
  impact: '同步已批准的提交。开启 prune 会删除不再声明的资源。'
};

export { reads as reconcileReads, reads as healthyReads } from './application-get.mjs';

export const render = ({ input }) => [{ method: 'POST', operation: 'sync',
  path: '/api/v1/applications/{resource.appName}/sync', json: { revision: input.revision, prune: input.prune } }];

export function interpret({ response }) {
  const status = response?.status;
  const phase = status?.operationState?.phase;
  if (['Running', 'Terminating'].includes(phase)) return { state: 'accepted' };
  if (['Failed', 'Error'].includes(phase)) return { state: 'rejected' };
  if (phase !== 'Succeeded') return { state: 'unknown' };
  return { state: 'applied', output: { syncedRevision: status.sync?.revision, healthStatus: status.health?.status,
    reconciledAt: status.reconciledAt } };
}
export const reconcile = interpret;

export function verify({ observed: { status }, input }) {
  return { passed: status?.operationState?.phase === 'Succeeded' && status.sync?.status === 'Synced' &&
    status.sync.revision === input.revision && status.health?.status === 'Healthy' };
}
export const healthy = verify;

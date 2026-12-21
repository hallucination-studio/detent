export const meta = {
  id: 'argocd.application-health',
  version: 1,
  binding: 'argocd',
  resourceType: 'argocd_app',
  effect: 'probe',
  carrier: 'http',
  freshness: { sampleTimePath: '/status/reconciledAt', maxStalenessSeconds: 120 },
  input: { expectedRevision: 'git-commit', notBefore: { type: 'string', required: false } }
};

export { reads } from './application-get.mjs';

export function verify({ observed: { status }, input }) {
  return { passed: status?.sync?.status === 'Synced' && status.sync.revision === input.expectedRevision &&
    status.health?.status === 'Healthy' &&
    (input.notBefore === undefined || Date.parse(status.reconciledAt) >= Date.parse(input.notBefore)) };
}
export const healthy = verify;

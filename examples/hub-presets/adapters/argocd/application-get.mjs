export const meta = {
  id: 'argocd.application-get',
  version: 1,
  binding: 'argocd',
  resourceType: 'argocd_app',
  effect: 'read',
  carrier: 'http',
  freshness: { sampleTimePath: '/status/reconciledAt', maxStalenessSeconds: 120 }
};

export const reads = () => [ { id: 'app', operation: 'application', path: '/api/v1/applications/{resource.appName}' } ];

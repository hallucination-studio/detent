export const meta = {
  id: 'monitoring.http-probe',
  version: 1,
  binding: 'monitoring',
  resourceType: 'endpoint',
  effect: 'probe',
  carrier: 'http',
  freshness: { sampleTimePath: '/timestamp', maxStalenessSeconds: 120 },
  input: {
    expectedRevision: { type: 'string', required: false },
    notBefore: { type: 'string', required: false }
  }
};

export const reads = () => [{ id: 'health', operation: 'health', path: '/services/{resource.service}/health' }];

export function verify({ observed, input }) {
  return { passed: observed.ready === true &&
    (input.expectedRevision === undefined || observed.version === input.expectedRevision) &&
    (input.notBefore === undefined || Date.parse(observed.timestamp) >= Date.parse(input.notBefore)) };
}

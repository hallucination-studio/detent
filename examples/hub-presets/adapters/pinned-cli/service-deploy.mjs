export const meta = {
  id: 'cli.service-deploy',
  version: 1,
  binding: 'deploy-cli',
  resourceType: 'service',
  effect: 'write',
  carrier: 'pinned-cli',
  description: 'Onboard any CLI-driven deployment tool (kubectl, helm, ansible, terraform, or custom binary) with zero platform code changes.',
  input: { releaseTag: { type: 'identifier' }, dryRun: { type: 'boolean', default: false } },
  output: { revision: 'string', status: 'string' }
};

const args = resource => ['--namespace', resource.namespace, '--service', resource.service];
export const reads = ({ resource }) => [{ id: 'current', operation: 'status', carrier: 'pinned-cli',
  args: ['status', ...args(resource), '--output', 'json'] }];

export const plan = ({ input, reads }) => ({ version: reads.current.revision, state: input });

export const render = ({ input, resource }) => [{
  id: 'apply', carrier: 'pinned-cli', binding: meta.binding, operation: 'apply',
  args: ['apply', ...args(resource), '--tag', input.releaseTag, '--dry-run=' + input.dryRun, '--output', 'json'],
}];

export const reconcileReads = reads;
export const reconcile = ({ response }) => ({ state: 'applied', output: { revision: response.revision, status: response.status } });
export const verify = ({ observed, state }) => ({ passed: observed.status === 'ready' && observed.revision === state.releaseTag });

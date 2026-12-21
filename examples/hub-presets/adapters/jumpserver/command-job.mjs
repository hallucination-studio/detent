export const meta = {
  id: 'jumpserver.command-job',
  version: 1,
  binding: 'jumpserver',
  resourceType: 'jms_env',
  effect: 'write',
  carrier: 'pipeline',
  units: { countResource: 'assetIds' },
  perTargetAliases: true,
  input: { commitSha: { type: 'git-commit', required: false } },
  perTarget: false
};

export { planCommandJob as plan, reconcileJob as reconcile } from './adapter.mjs';

import { jobStep } from './adapter.mjs';
export { revisionReads as reads, taskReads as reconcileReads } from './adapter.mjs';

export function nextStep(ctx) {
  return jobStep(ctx, { prefix: 'repo/', generatedAtRoot: true, generatedFiles: ctx.state.generatedFiles });
}

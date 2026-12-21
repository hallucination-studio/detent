export const meta = {
  id: 'jumpserver.shell-command',
  version: 1,
  binding: 'jumpserver',
  resourceType: 'jms_env',
  effect: 'write',
  carrier: 'pipeline',
  units: { countResource: 'assetIds' },
  impact: '逐台运行已登记的命令，按退出码核对结果。',
  perTarget: true
};

export { planShell as plan, reconcileSshHost as reconcile } from './adapter.mjs';

import { issue } from './adapter.mjs';

export function nextStep({ phase, steps, item, resource }) {
  if (phase === 'shared' || steps.shell) return { done: true };
  if (!steps.issue) return { step: issue('issue_write', item, resource.account) };
  return { step: { id: 'shell', carrier: 'ssh', binding: 'jumpserver-koko', operation: 'ssh.run',
    authFromStep: 'issue', command: { template: '{value}', fromResource: 'shellCommand' }, saveTask: true } };
}

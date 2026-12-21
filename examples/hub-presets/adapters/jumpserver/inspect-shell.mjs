export const meta = {
  id: 'jumpserver.inspect-shell',
  description: 'Run an allowlisted read-only shell command via JumpServer SSH connection token. input.asset must be an asset UUID; on JumpServer v4+, resource slot readonlyAccount must be the granted account UUID (not username).',
  version: 1,
  binding: 'jumpserver',
  resourceType: 'jms_env',
  effect: 'read',
  carrier: 'pipeline',
  input: { asset: 'identifier', command: { type: 'string', maxLength: 8192 } }
};

import { issue } from './adapter.mjs';

export function render({ input: { asset, command }, resource }) {
  if (!resource.allowedAssets.includes(asset) || resource.blockedAssets.includes(asset) ||
      !resource.inspectCommands.includes(command)) return [];
  return [issue('issue_read', asset, resource.readonlyAccount),
    { id: 'shell', carrier: 'ssh', binding: 'jumpserver-koko', operation: 'ssh.exec', authFromStep: 'issue', command }];
}

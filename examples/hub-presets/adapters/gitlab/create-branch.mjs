export const meta = {
  id: 'gitlab.create-branch',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  effect: 'write',
  carrier: 'http',
  input: { ref: { type: 'git-ref', default: 'main' }, branch: 'git-ref' },
  output: { branch: 'git-ref', commitSha: 'git-commit' }
};

export { planBranch as plan } from './adapter.mjs';

export const reads = () => [{ id: 'commit', operation: 'commit', path: '/projects/{resource.projectId}/repository/commits/{input.ref}' }];
export const render = ({ input, state }) => [{ operation: 'create_branch', method: 'POST',
  path: '/projects/{resource.projectId}/repository/branches', json: { branch: input.branch, ref: state.sha } }];
export const reconcileReads = () => [{ id: 'head', operation: 'branch',
  path: '/projects/{resource.projectId}/repository/branches/{input.branch}' }];
export const reconcile = ({ response }) => ({ state: 'applied', output: { branch: response.name, commitSha: response.commit?.id } });
export const verify = ({ observed, input, state }) =>
  ({ passed: observed.name === input.branch && observed.commit?.id === state.sha });

export const meta = {
  id: 'gitlab.init-empty-repo',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  effect: 'write',
  carrier: 'http',
  input: {
    files: { type: 'file-map', maxItems: 128 },
    commitMessage: { type: 'string', default: 'detent init-empty-repo', maxLength: 512 },
    defaultBranch: { type: 'git-ref', required: false },
    fileModes: { type: 'object', required: false },
    binaryFiles: { type: 'object', required: false }
  },
  output: { branch: 'git-ref', commitSha: 'git-commit' }
};

export { planCommit as plan, reconcileCommit as reconcile } from './adapter.mjs';

export { renderCommit as render } from './adapter.mjs';
export const reads = () => [{ id: 'project', operation: 'project', path: '/projects/{resource.projectId}' }];
export const reconcileReads = () => [{ id: 'head', operation: 'branch',
  path: '/projects/{resource.projectId}/repository/branches/{param.branch}' }];

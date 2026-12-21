export const meta = {
  id: 'gitlab.open-mr',
  description: 'Open a GitLab merge request. When promotionOnly is true, omit title to use the default template and enable delegated auto-approval; passing a custom title downgrades to human approval.',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  effect: 'write',
  carrier: 'http',
  input: {
    expectedSourceSha: 'git-commit',
    sourceBranch: { type: 'git-ref', required: false },
    title: { type: 'string', required: false, maxLength: 255 }
  },
  output: { mrIid: 'integer', sourceSha: 'git-commit' }
};

export { planOpenMr as plan, reconcileOpenMr as reconcile } from './adapter.mjs';

import { trailers } from './adapter.mjs';

export const reconcileReads = ({ input, resource }) => [{ id: 'opened', operation: 'merge_requests',
  path: '/projects/{resource.projectId}/merge_requests', paginate: { maxPages: 10 },
  query: { state: 'opened', source_branch: input.sourceBranch ?? resource.sourceBranch, target_branch: resource.targetBranch } }];

export const reads = ctx => [{ id: 'source', operation: 'branch', path: '/projects/{resource.projectId}/repository/branches/{param.branch}',
  params: { branch: ctx.input.sourceBranch ?? ctx.resource.sourceBranch } }, ...reconcileReads(ctx)];

export const render = ({ state, resource, meta }) => [{ operation: 'create_mr', method: 'POST',
  path: '/projects/{resource.projectId}/merge_requests', json: { source_branch: state.sourceBranch,
    target_branch: resource.targetBranch, title: state.title, remove_source_branch: false, description: '\n\n' + trailers(meta) } }];

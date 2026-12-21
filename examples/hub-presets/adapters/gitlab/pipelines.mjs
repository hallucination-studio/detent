export const meta = {
  id: 'gitlab.pipelines',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: {
    ref: { type: 'git-ref', required: false },
    sha: { type: 'git-commit', required: false },
    status: { type: 'string', required: false }
  }
};

export { interpretPipelines as interpret } from './adapter.mjs';

export const reads = ({ input }) => [
  {
    id: 'result',
    operation: 'pipelines',
    path: '/projects/{resource.projectId}/pipelines',
    query: { ref: input.ref, sha: input.sha, status: input.status },
    paginate: { maxPages: 10 }
  }
];

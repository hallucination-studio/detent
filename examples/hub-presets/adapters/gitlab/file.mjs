export const meta = {
  id: 'gitlab.file',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: { path: 'repo-path', ref: { type: 'git-ref', required: false, default: 'HEAD' } }
};

export const reads = ({ input }) => [
  {
    id: 'result',
    operation: 'file',
    path: '/projects/{resource.projectId}/repository/files/{input.path}/raw',
    query: { ref: input.ref },
    responseMode: 'text'
  }
];

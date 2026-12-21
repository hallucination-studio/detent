export const meta = {
  id: 'gitlab.mr-changes',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: { mrIid: { type: 'integer', min: 1 } }
};

export const reads = () => [
  {
    id: 'result',
    operation: 'mr_changes',
    path: '/projects/{resource.projectId}/merge_requests/{input.mrIid}/changes'
  }
];

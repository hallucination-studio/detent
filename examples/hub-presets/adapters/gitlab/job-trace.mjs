export const meta = {
  id: 'gitlab.job-trace',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: { jobId: { type: 'integer', min: 1 } }
};

export const reads = () => [
  {
    id: 'result',
    operation: 'job_trace',
    path: '/projects/{resource.projectId}/jobs/{input.jobId}/trace',
    responseMode: 'tail'
  }
];

export const meta = {
  id: 'gitlab.pipeline-jobs',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: {
    pipelineId: { type: 'integer', min: 1 },
    includeRetried: { type: 'boolean', required: false }
  }
};

export { prioritizeJobs as transform } from './adapter.mjs';

export const reads = ({ input }) => [
  {
    id: 'result',
    operation: 'pipeline_jobs',
    path: '/projects/{resource.projectId}/pipelines/{input.pipelineId}/jobs',
    query: { include_retried: input.includeRetried },
    paginate: { maxPages: 10 }
  }
];

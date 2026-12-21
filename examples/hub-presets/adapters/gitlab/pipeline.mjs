export const meta = {
  id: 'gitlab.pipeline',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  carrier: 'http',
  effect: 'read',
  input: { pipelineId: { type: 'integer', min: 1 } }
};

export const reads = () => [
  {
    id: 'result',
    operation: 'pipeline',
    path: '/projects/{resource.projectId}/pipelines/{input.pipelineId}'
  }
];

export function interpret({ response }) {
  const { status } = response;
  if (status === 'success') return { state: 'applied' };
  if (['failed', 'canceled'].includes(status)) return { state: 'rejected' };
  return { state: ['created', 'running', 'pending', 'preparing', 'waiting_for_resource', 'scheduled'].includes(status)
    ? 'pending' : 'unknown' };
}

export const meta = {
  id: 'jumpserver.job-status',
  version: 1,
  binding: 'jumpserver',
  resourceType: 'jms_env',
  effect: 'read',
  carrier: 'http',
  input: { taskId: 'identifier' }
};

export { interpretJobStatus as interpret } from './adapter.mjs';

export const reads = () => [
  {
    id: 'detail',
    operation: 'task_detail',
    path: '/api/v1/ops/job-execution/task-detail/{input.taskId}/'
  }
];

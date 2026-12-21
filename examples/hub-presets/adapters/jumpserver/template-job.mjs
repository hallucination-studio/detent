export const meta = {
  id: 'jumpserver.template-job',
  version: 1,
  binding: 'jumpserver',
  resourceType: 'jms_env',
  effect: 'write',
  carrier: 'http',
  units: { countResource: 'assetIds' },
  perTargetAliases: true,
  perTarget: false
};

export { planTemplateJob as plan, reconcileTemplateJob as reconcile } from './adapter.mjs';

import { taskReads } from './adapter.mjs';

export const render = ({ resource, meta }) => [{ operation: 'execute_job', method: 'POST',
  path: '/api/v1/ops/job-executions/', json: { job: resource.jobTemplateId, parameters: { jms_external_key: meta.effectId } },
  saveTask: { idPath: '/id', fallbackIdPaths: ['/task_id'] } }];

export const reconcileReads = ctx => ctx.task?.taskId ? taskReads(ctx) : [{
  id: 'search', operation: 'job_executions', path: '/api/v1/ops/job-executions/',
  query: { job: ctx.resource.jobTemplateId, limit: 50 },
  paginate: { mode: 'cursor', maxPages: 10, itemsPath: '/results', nextCursorPath: '/next' },
}];

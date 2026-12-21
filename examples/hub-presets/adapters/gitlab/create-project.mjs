export const meta = {
  id: 'gitlab.create-project',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  effect: 'write',
  carrier: 'http',
  description: 'Create a new GitLab repository for cold-starting a project from an empty hub.',
  input: {
    name: { type: 'identifier' },
    path: { type: 'identifier', required: false },
    namespaceId: { type: 'integer', min: 1, required: false },
    visibility: { type: 'string', enum: [ 'private', 'internal', 'public' ], default: 'private' },
    defaultBranch: { type: 'git-ref', default: 'main' },
    initializeWithReadme: { type: 'boolean', default: false }
  },
  output: { projectId: 'integer', pathWithNamespace: 'string', defaultBranch: 'git-ref' }
};

export { reconcileCreateProject as reconcile } from './adapter.mjs';

const existing = { id: 'project', operation: 'project', path: '/projects/{resource.projectId}', optional: true };

export function reads({ input, resource }) {
  const requests = [];
  if (resource.projectId != null) requests.push({ ...existing, id: 'existing' });
  if (input.namespaceId != null) requests.push({ id: 'namespace', operation: 'group', path: '/groups/{input.namespaceId}', optional: true });
  return requests;
}

export function plan({ input: { name, path = name, defaultBranch }, reads }) {
  return { check: reads.existing == null, version: 'empty', state: { name, path, defaultBranch } };
}

export function render({ input, state }) {
  return [{ operation: 'create_project', method: 'POST', path: '/projects', saveTask: { idPath: '/id' },
    json: { name: input.name, path: state.path, namespace_id: input.namespaceId, visibility: input.visibility,
      default_branch: input.defaultBranch, initialize_with_readme: input.initializeWithReadme } }];
}

export function reconcileReads({ input, resource, task }) {
  const requests = resource.projectId == null ? [] : [existing];
  requests.push(task?.id != null
    ? { id: 'created', operation: 'project_by_id', path: '/projects/{task.id}', optional: true }
    : { id: 'lookup', operation: 'projects', path: '/projects', query: { search: input.path ?? input.name }, optional: true });
  return requests;
}

export const verify = ({ observed, state }) => ({ passed: observed.id != null && observed.default_branch === state.defaultBranch });

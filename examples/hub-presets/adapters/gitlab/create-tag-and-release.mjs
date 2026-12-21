export const meta = {
  id: 'gitlab.create-tag-and-release',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  effect: 'write',
  carrier: 'pipeline',
  input: {
    ref: { type: 'git-ref', default: 'main' },
    tagName: 'git-ref',
    message: { type: 'string', required: false, maxLength: 512 },
    name: { type: 'string', required: false, maxLength: 512 },
    description: { type: 'string', required: false, maxLength: 65536 }
  },
  output: { tagName: 'git-ref', commitSha: 'git-commit' }
};

export { planCreateTagAndRelease as plan, reconcileRelease as reconcile } from './adapter.mjs';

export const reconcileReads = () => [
  { id: 'tag', operation: 'tag', path: '/projects/{resource.projectId}/repository/tags/{input.tagName}', optional: true },
  { id: 'release', operation: 'release', path: '/projects/{resource.projectId}/releases/{input.tagName}', optional: true },
];

export const reads = () => [{ id: 'commit', operation: 'commit', path: '/projects/{resource.projectId}/repository/commits/{input.ref}' },
  ...reconcileReads()];

export function render({ input, state }) {
  const { tagName, message, name, description } = input;
  const steps = [];
  if (!state.tagged) steps.push({ id: 'tag', operation: 'create_tag', method: 'POST',
    path: '/projects/{resource.projectId}/repository/tags', json: { tag_name: tagName, ref: state.sha, message: message ?? tagName } });
  if (!state.released) steps.push({ id: 'release', operation: 'create_release', method: 'POST',
    path: '/projects/{resource.projectId}/releases', json: { tag_name: tagName, name: name ?? tagName,
      description: description ?? message ?? name ?? tagName } });
  return steps;
}

export const meta = {
  id: 'gitlab.append-commit',
  version: 1,
  binding: 'gitlab',
  resourceType: 'project',
  effect: 'write',
  carrier: 'http',
  input: {
    files: { type: 'file-map', maxItems: 512 },
    commitMessage: { type: 'string', default: 'detent append-commit', maxLength: 512 },
    mrIid: { type: 'integer', min: 1 },
    expectedSourceSha: 'git-commit',
    deleteFiles: { type: 'string-array', required: false, maxItems: 512 },
    fileModes: { type: 'object', required: false },
    binaryFiles: { type: 'object', required: false }
  },
  output: { branch: 'git-ref', commitSha: 'git-commit' }
};

export { planCommit as plan, reconcileCommit as reconcile } from './adapter.mjs';

export { renderCommit as render } from './adapter.mjs';

const source = { id: 'source', operation: 'branch', path: '/projects/{resource.projectId}/repository/branches/{read.mr.source_branch}' };
export function reads({ input, reads }) {
  if (!reads.mr) return [{ id: 'mr', operation: 'merge_request',
    path: '/projects/{resource.projectId}/merge_requests/{input.mrIid}' }, source];
  if (reads.latest) return [];
  const paths = [...Object.keys(input.files), ...Object.keys(input.binaryFiles ?? {}), ...input.deleteFiles ?? []].sort();
  if (paths.length > 512 || new Set(paths).size !== paths.length) throw Error('INVALID_TREE');
  const files = paths.map((item, i) => ({ id: 'file_' + i, operation: 'file_meta', optional: true, params: { item },
    path: '/projects/{resource.projectId}/repository/files/{param.item}', query: { ref: reads.source.commit.id } }));
  return [...files, { ...source, id: 'latest' }];
}

export const reconcileReads = ({ state }) => [{ id: 'commits', operation: 'commits',
  path: '/projects/{resource.projectId}/repository/commits', query: { ref_name: state.branch }, paginate: { maxPages: 10 } }];

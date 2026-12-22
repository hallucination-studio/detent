export const common = { version: 1, binding: 'github', resourceType: 'repository', carrier: 'http' };
export const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
export const blocked = { check: false, delegateReady: false };
export const unknown = { state: 'unknown' };
export const sha = value => typeof value === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
export const prNumber = { type: 'integer', min: 1 };

export function path({ owner, repo }) {
  if (typeof owner !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(owner) ||
      typeof repo !== 'string' || !/^[\w.-]{1,100}$/.test(repo) || repo === '.' || repo === '..')
    throw Error('INVALID_REPOSITORY');
  return '/repos/{resource.owner}/{resource.repo}';
}

export function get(resource, id, operation, suffix, options = {}) {
  return { id, operation, method: 'GET', path: path(resource) + suffix, headers, ...options };
}
export const pull = resource => get(resource, 'pr', 'pull_request', '/pulls/{input.prNumber}');
export const workflow = resource => get(resource, 'run', 'workflow_run', '/actions/runs/{input.runId}');
export const branch = (resource, id, name) =>
  get(resource, id, 'branch', '/branches/{param.branch}', { params: { branch: name } });

export function branchPrefix(resource, head) {
  return typeof head === 'string' && head !== resource.targetBranch &&
    Array.isArray(resource.allowedBranchPrefixes) && resource.allowedBranchPrefixes.some(prefix =>
      typeof prefix === 'string' && prefix && head.startsWith(prefix));
}

function allowedPath(rules, name) {
  return typeof name === 'string' && name.isWellFormed() && !/[\\\x00-\x1f\x7f]/.test(name) &&
    name.split('/').every(p => p && p !== '.' && p !== '..' && p.toLowerCase() !== '.git') &&
    rules.some(rule => rule === '**' || rule === name || rule.endsWith('/**') && name.startsWith(rule.slice(0, -2)));
}

export function compare(resource, base, head) {
  if (!sha(base) || !sha(head)) throw Error('INVALID_REVISION');
  return get(resource, 'diff', 'compare', '/compare/{param.range}', { params: { range: base + '...' + head } });
}

export function allowedDiff(resource, diff, base) {
  const files = diff?.files;
  // GitHub caps compare at 300 paths. A full page cannot prove completeness.
  return diff?.base_commit?.sha === base && Array.isArray(files) && files.length > 0 && files.length < 300 &&
    Array.isArray(resource.allowedPaths) && files.every(file => allowedPath(resource.allowedPaths, file.filename) &&
      (file.status !== 'renamed' && file.previous_filename === undefined ||
        allowedPath(resource.allowedPaths, file.previous_filename)));
}

export function sameRepo(resource, pr) {
  const name = (resource.owner + '/' + resource.repo).toLowerCase();
  return [pr?.base, pr?.head].every(ref => ref?.repo?.full_name?.toLowerCase() === name);
}

export function trailers({ effectId, requestDigest }) {
  if (!effectId || !requestDigest) throw Error('MISSING_PROOF');
  return 'detent-effect: ' + effectId + '\ndetent-request: ' + requestDigest;
}
export function matches(message, meta) {
  return typeof message === 'string' && message.replaceAll('\r\n', '\n').trimEnd().split('\n').slice(-2).join('\n') === trailers(meta);
}

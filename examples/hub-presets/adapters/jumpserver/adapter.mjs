const unknown = { state: 'unknown' };
const valid = id => typeof id === 'string' && /^[\w-]{1,128}$/.test(id);
const allowed = (r, id) => valid(id) && r.allowedAssets.includes(id) && !r.blockedAssets.includes(id);
const rows = data => Array.isArray(data) ? data : data.results;
const status = data => String(data?.status?.value ?? data?.status ?? '').toLowerCase();
const terminal = ['success', 'failed', 'failure', 'error', 'partial', 'timeout', 'canceled', 'cancelled'];

export function filterAssets({ data, resource }) {
  const list = rows(data);
  const assets = list.filter(a => a.is_active !== false && allowed(resource, a.id))
    .map(({ id, name, address, platform, labels }) => ({ id, name, address, platform, labels }));
  const incomplete = Array.isArray(data) ? list.length >= 100 :
    (!!data.next || typeof data.count === 'number' && data.count > list.length || list.length >= 100);
  return { assets, commands: resource.inspectCommands, incomplete };
}

function targets(resource) {
  const { assetIds, account } = resource;
  if (!assetIds.length || new Set(assetIds).size !== assetIds.length || !assetIds.every(id => allowed(resource, id)) ||
      !/^[\w@.-]{1,128}$/.test(account ?? '')) throw Error('UNAUTHORIZED_ASSET');
  return { assetIds, account };
}
export function planShell({ resource }) {
  return { state: targets(resource), payload: { command: resource.shellCommand }, delegateReady: false };
}
export function planTemplateJob({ resource }) {
  if (!valid(resource.jobTemplateId)) throw Error('INVALID_JOB');
  return { state: targets(resource), payload: { job: resource.jobTemplateId }, delegateReady: false };
}

function plan({ resource, input, reads }, files) {
  const commitSha = input.commitSha ?? reads.revision?.id;
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commitSha)) throw Error('INVALID_REVISION');
  const parameters = resource.extraVars ?? {};
  if (Object.hasOwn(parameters, 'jms_external_key')) throw Error('RESERVED_PARAMETER');
  const state = { ...targets(resource), commitSha, parameters, instant: !Object.keys(parameters).length, ...files };
  return { version: commitSha, state, payload: { commitSha, assetIds: state.assetIds, parameters },
    impact: '在 ' + state.assetIds.length + ' 台资产执行固定版本 ' + commitSha.slice(0, 12) + '。' };
}

export function planPlaybookJob(ctx) {
  const entryPath = ctx.resource.playbookPath;
  if (!entryPath || /[{}\\\0]/.test(entryPath) || entryPath.split('/').some(p => !p || p === '.' || p === '..'))
    throw Error('INVALID_ENTRY');
  const copy = entryPath.includes('/')
    ? { entryPath, dirs: ['roles', 'group_vars', 'host_vars', 'collections', 'templates', 'files', 'vars', 'inventory', 'requirements.yml'] }
    : undefined;
  const mainYml = entryPath === 'main.yml' ? undefined : JSON.stringify([{ import_playbook: entryPath }]) + '\n';
  return plan(ctx, { mainYml, copy });
}

const shQuote = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
const FORBIDDEN_EXTRA_VARS = new Set(['PATH', 'IFS', 'ENV', 'BASH_ENV', 'SHELL', 'HOME', 'TMPDIR', 'NODE_OPTIONS', 'PYTHONPATH', 'PYTHONSTARTUP']);
function extraVarExports(extraVars = {}) {
  if (Object.hasOwn(extraVars, 'jms_external_key')) throw Error('RESERVED_PARAMETER');
  return Object.entries(extraVars).map(([key, value]) => {
    const upper = key.toUpperCase();
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(key) || FORBIDDEN_EXTRA_VARS.has(upper) ||
        upper.startsWith('LD_') || upper.startsWith('DYLD_')) throw Error('INVALID_EXTRA_VAR');
    if (typeof value === 'number' && !Number.isFinite(value)) throw Error('INVALID_EXTRA_VAR');
    const rendered = value === null || value === undefined ? ''
      : typeof value === 'object' ? JSON.stringify(value) : String(value);
    if (rendered.includes('\0')) throw Error('INVALID_EXTRA_VAR');
    return 'export ' + key + '=' + shQuote(rendered);
  });
}

export function planCommandJob(ctx) {
  const { command } = ctx.resource;
  if (!command?.trim() || command.length > 8192 || /[;&|\x60$><\r\n\0{}]/.test(command)) throw Error('INVALID_COMMAND');
  const exports = extraVarExports(ctx.resource.extraVars);
  const jobScript = '#!/bin/sh\nset -eu\n' + (exports.length ? exports.join('\n') + '\n' : '') + command + '\n';
  const dir = '{{ detent_job_dir.path }}';
  const play = [{ hosts: 'all', gather_facts: false, tasks: [
    { 'ansible.builtin.tempfile': { state: 'directory' }, register: 'detent_job_dir' },
    { block: [
      { 'ansible.builtin.copy': { src: 'repo/', dest: dir + '/repo/' } },
      { 'ansible.builtin.copy': { src: 'job.sh', dest: dir + '/job.sh', mode: '0600' } },
      { 'ansible.builtin.command': { argv: ['/bin/sh', dir + '/job.sh'], chdir: dir + '/repo' } },
    ], always: [{ 'ansible.builtin.file': { path: dir, state: 'absent' } }] },
  ] }];
  return plan(ctx, { generatedFiles: { 'job.sh': jobScript, 'main.yml': JSON.stringify(play) + '\n' } });
}

export function interpretJobStatus({ response }) {
  const result = status(response);
  return { state: !terminal.includes(result) ? 'pending' : result === 'success' ? 'applied' : 'rejected' };
}

export function reconcileJob({ reads: { detail }, resource: { assetIds } }) {
  const result = status(detail);
  if (!terminal.includes(result)) return unknown;
  const summary = detail.summary ?? {};
  const names = (...keys) => new Set(keys.flatMap(k => {
    const v = summary[k];
    return Array.isArray(v) ? v : v && typeof v === 'object' ? Object.keys(v) : [];
  }));
  const ok = names('ok', 'success'), failed = names('failed', 'failures', 'dark', 'unreachable'), skipped = names('skipped');
  const known = [...new Set([...ok, ...failed, ...skipped])];
  if (result !== 'success' && !known.length && typeof summary.error === 'string' && summary.error.trim())
    return { state: 'rejected', detail: 'JMS_JOB_FAILED' };
  if (known.some(h => typeof h !== 'string' || !h || h.includes('['))) return unknown;
  // A recap keyed by inventory names must account for every asset. Never zip aliases to IDs by position.
  const hosts = known.some(h => !assetIds.includes(h)) ? known : assetIds;
  if (hosts.length !== assetIds.length) return unknown;
  const perTarget = Object.fromEntries(hosts.map(h => [h, failed.has(h) ? 'failed' : skipped.has(h) ? 'skipped' :
    ok.has(h) || result === 'success' ? 'applied' : 'failed']));
  const applied = Object.values(perTarget).filter(v => v === 'applied').length;
  return { state: applied ? 'applied' : 'rejected', applied, perTarget,
    ...(applied && applied < hosts.length && { detail: 'PARTIAL_HOSTS' }) };
}

export function reconcileTemplateJob(ctx) {
  if (ctx.task) return reconcileJob(ctx);
  const { search } = ctx.reads;
  const list = rows(search);
  if (Array.isArray(search) ? list.length >= 50 : (search.next || search.count > list.length)) return unknown;
  const matches = list.filter(run => (run.parameters?.jms_external_key ?? run.jms_external_key) === ctx.meta.effectId);
  if (matches.length !== 1) return unknown;
  const taskId = matches[0].task_id ?? matches[0].id;
  return valid(taskId) ? { state: 'accepted', taskId } : unknown;
}

export function reconcileSshHost({ task }) {
  const exit = task?.stepOutputs.shell?.exitCode;
  return !Number.isInteger(exit) ? unknown : { state: exit === 0 ? 'applied' : 'rejected' };
}

export const revisionReads = ({ input, resource }) => input.commitSha ? [] : [{
  id: 'revision', binding: 'gitlab', resourceType: 'project', resourceOverride: { projectId: 'repoProjectId' },
  operation: 'commit', path: '/projects/{resource.projectId}/repository/commits/{param.ref}', params: { ref: resource.ref },
}];

export const taskReads = ({ task }) => task?.taskId ? [{ id: 'detail', operation: 'task_detail',
  path: '/api/v1/ops/job-execution/task-detail/{task.taskId}/' }] : [];

export function jobStep({ meta, phase, state, steps, task }, archive) {
  if (phase === 'target' || task?.taskId) return { done: true };
  const name = 'detent-' + meta.effectId;
  if (!Object.hasOwn(steps, 'upload')) return { step: {
    id: 'upload', operation: 'upload', method: 'POST', path: '/api/v1/ops/playbooks/',
    multipart: [{ name: 'scope', value: 'private' }, { name: 'name', value: name },
      { name: 'path', filename: 'playbook.zip', contentType: 'application/zip', archive: {
        binding: 'gitlab', resourceType: 'project', resourceOverride: { projectId: 'repoProjectId' },
        operation: 'archive', path: '/projects/{resource.projectId}/repository/archive.zip',
        commitSha: state.commitSha, query: { sha: state.commitSha }, stripRoot: true, ...archive,
      } }],
  } };
  if (!valid(steps.upload?.id)) throw Error('MISSING_UPLOAD');
  if (!Object.hasOwn(steps, 'create_job')) return { step: {
    id: 'create_job', operation: 'create_job', method: 'POST', path: '/api/v1/ops/jobs/',
    json: { type: 'playbook', playbook: steps.upload.id, assets: state.assetIds, runas: state.account,
      runas_policy: 'skip', is_periodic: false, instant: state.instant, name },
    saveTask: { idPath: '/task_id', ifPresent: true },
  } };
  if (!valid(steps.create_job?.id) || steps.execute_job) throw Error('MISSING_TASK');
  return { step: {
    id: 'execute_job', operation: 'execute_job', method: 'POST', path: '/api/v1/ops/job-executions/',
    json: { job: steps.create_job.id, parameters: state.parameters },
    saveTask: { idPath: '/id', fallbackIdPaths: ['/task_id'] },
  } };
}

export function issue(operation, asset, account) {
  return { id: 'issue', operation, method: 'POST', effect: 'credential-issue',
    path: '/api/v1/authentication/connection-token/',
    json: { asset, account, protocol: 'ssh', connect_method: 'ssh_client' },
    secretOutput: { consumerBinding: 'jumpserver-koko', username: { path: '/id', prefix: 'JMS-' },
      password: { path: '/value', fallbackPaths: ['/password', '/token'] }, ttlSeconds: 60 } };
}

const unknown = { state: 'unknown' };
const valid = id => typeof id === 'string' && /^[\w-]{1,128}$/.test(id);
const allowed = (r, id) => valid(id) && r.allowedAssets.includes(id) && !r.blockedAssets.includes(id);
const rows = data => Array.isArray(data) ? data : data.results;
const status = data => String(data?.status?.value ?? data?.status ?? '').toLowerCase();
const terminal = ['success', 'failed', 'failure', 'error', 'partial', 'timeout', 'canceled', 'cancelled'];

export function filterAssets({ data, resource }) {
  const assets = rows(data).filter(a => a.is_active !== false && allowed(resource, a.id))
    .map(({ id, name, address, platform, labels }) => ({ id, name, address, platform, labels }));
  return { assets, commands: resource.inspectCommands, incomplete: !!data.next || rows(data).length === 100 };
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
  const copy = entryPath.includes('/') ? { entryPath, dirs: ['roles', 'group_vars', 'host_vars'] } : undefined;
  const mainYml = entryPath === 'main.yml' ? undefined : JSON.stringify([{ import_playbook: entryPath }]) + '\n';
  return plan(ctx, { mainYml, copy });
}

export function planCommandJob(ctx) {
  const { command } = ctx.resource;
  if (!command?.trim() || command.length > 8192 || /[;&|\x60$><\r\n\0{}]/.test(command)) throw Error('INVALID_COMMAND');
  const dir = '{{ detent_job_dir.path }}';
  const play = [{ hosts: 'all', gather_facts: false, tasks: [
    { 'ansible.builtin.tempfile': { state: 'directory' }, register: 'detent_job_dir' },
    { block: [
      { 'ansible.builtin.copy': { src: 'repo/', dest: dir + '/repo/' } },
      { 'ansible.builtin.copy': { src: 'job.sh', dest: dir + '/job.sh', mode: '0600' } },
      { 'ansible.builtin.command': { argv: ['/bin/sh', dir + '/job.sh'], chdir: dir + '/repo' } },
    ], always: [{ 'ansible.builtin.file': { path: dir, state: 'absent' } }] },
  ] }];
  return plan(ctx, { generatedFiles: { 'job.sh': '#!/bin/sh\nset -eu\n' + command + '\n',
    'main.yml': JSON.stringify(play) + '\n' } });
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
  if (search.next || search.count > rows(search).length) return unknown;
  const matches = rows(search).filter(run => (run.parameters?.jms_external_key ?? run.jms_external_key) === ctx.meta.effectId);
  if (matches.length !== 1) return unknown;
  const taskId = matches[0].task_id ?? matches[0].id;
  return valid(taskId) ? { state: 'accepted', taskId } : unknown;
}

export function reconcileSshHost({ task }) {
  const exit = task?.stepOutputs.shell?.exitCode;
  return !Number.isInteger(exit) ? unknown : { state: exit === 0 ? 'applied' : 'rejected' };
}

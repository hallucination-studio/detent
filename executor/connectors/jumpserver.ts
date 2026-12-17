import { execFile } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isPermittedServiceOrigin, redactOutbound } from '../../gitlab/src/index.ts';
import { digest } from '../seal.ts';
import { commit, isValidRepoPath, refName } from './git.ts';
import { buildZipArchive, extractZipArchive } from './zip.ts';
import { bounded, observation, readEndpoint, responseBytes, type Limits } from './types.ts';
import { z } from 'zod';
import { fields, parameters } from './http.ts';
import { sealedTarget, type Evidence, type LocalOptions, type Plan, type Target } from './target.ts';

export interface JumpServerConfig {
  baseUrl?: string;
  readToken?: string;
  readonlyAccount?: string;
  allowedAssets?: string[];
  blockedAssets?: string[];
  commands?: string[];
  apiVersion?: 'gateway' | 'v4';
  orgId?: string;
  accessKeyId?: string;
  accessKeySecret?: string;
  inspectChannels?: Record<string, 'shell' | 'job_center'>;
  shellTransport?: 'auto' | 'koko' | 'adhoc';
  kokoHost?: string;
  kokoPort?: number;
  kokoHostKey?: string;
  allowPrefixes?: string[];
  timeoutMs?: number;
  sshRunner?: typeof execKokoSsh;
  fetch?: typeof fetch;
}

export class JumpServer {
  constructor(private readonly config: JumpServerConfig, private readonly limits: Limits) {}

  async jobStatus(task: string) {
    const status = statusOf(await apiV4(this.config).detail(task));
    const terminal = ['success', 'failed', 'failure', 'error', 'partial', 'timeout', 'canceled', 'cancelled'].includes(status);
    return { terminal, summary: terminal ? 'JumpServer 作业状态为 ' + status : '尚未核实作业终态' };
  }

  listAssets() { return this.read(); }
  inspectAsset(asset: string, command: string) { return this.read({ asset, command }); }

  private allowed(asset: string) {
    return /^[\w-]+$/.test(asset) && !!this.config.allowedAssets?.includes(asset) && !this.config.blockedAssets?.includes(asset);
  }

  private async read(input?: { asset: string; command: string }) {
    if (this.config.apiVersion === 'v4') return inspectV4(this.config, this.limits, input);
    const { baseUrl, readToken, readonlyAccount, commands } = this.config;
    const source = input?.asset ?? 'assets';
    const missingLayers = Object.entries({ JUMPSERVER_BASE_URL: baseUrl, JUMPSERVER_READ_TOKEN: readToken,
      JUMPSERVER_READONLY_ACCOUNT: readonlyAccount }).filter(([, v]) => !v?.trim()).map(([k]) => k);
    if (missingLayers.length || !baseUrl || !readToken || !readonlyAccount)
      return observation('jumpserver', source, 'unconfigured', '只读入口尚未配齐', { missingLayers });
    if (input && (!this.allowed(input.asset) || !commands?.includes(input.command)))
      return observation('jumpserver', source, 'unauthorized', '资产或只读操作不在授权范围', { missingLayers: ['asset_rule'] });
    // The read-only gateway resolves exact operation names, never a shell interpolated here.
    const route = '/accounts/' + encodeURIComponent(readonlyAccount) + '/assets' +
      (input ? '/' + input.asset + '/read/' + encodeURIComponent(input.command) : '');
    try {
      const { data, truncated, status } = await readEndpoint(baseUrl, route, readToken, this.limits);
      if (status === 401 || status === 403) return observation('jumpserver', source, 'unauthorized', '只读身份被拒绝',
        { missingLayers: [status === 401 ? 'JUMPSERVER_READ_TOKEN' : 'JUMPSERVER_READONLY_ACCOUNT'] });
      if (status !== 200) throw Error('UPSTREAM');
      if (input) return observation('jumpserver', source, 'ok', '资产只读采样', { data, truncated, coverage: input.command });
      const assets = Array.isArray(data) ? data : (data as { results?: unknown })?.results;
      if (!Array.isArray(assets)) throw Error('INVALID_ASSETS');
      const ids = assets.map(item => typeof item === 'string' ? item : item?.id)
        .filter((id): id is string => typeof id === 'string' && this.allowed(id));
      return observation('jumpserver', source, 'ok', '当前可读资产', { data: { assets: ids, commands: commands ?? [] }, truncated });
    } catch { return observation('jumpserver', source, 'unavailable', '未能取得只读样本'); }
  }
}

export const template = z.strictObject({
  asset: z.string().regex(/^[\w-]{1,80}$/), action: z.string().regex(/^[\w-]{1,80}$/), fields,
});

export function assetPlan(policy: z.infer<typeof template>, input: unknown): Plan {
  const { asset, action } = policy;
  return { payload: { asset, action, parameters: parameters(policy.fields, input) }, units: 1,
    impact: '只在资产 ' + asset + ' 上执行一次登记动作 ' + action + '。' };
}

export function signJumpServerRequest(input: {
  accessKeyId: string; accessKeySecret: string; method: string; pathWithQuery: string; date?: string; orgId?: string;
}): Record<string, string> {
  const { accessKeyId, accessKeySecret, method, pathWithQuery, date = new Date().toUTCString(), orgId } = input;
  if (!/^[\w.-]+$/.test(accessKeyId) || !accessKeySecret) throw Error('INVALID_ACCESS_KEY');
  const raw = '(request-target): ' + method.toLowerCase() + ' ' + pathWithQuery + '\naccept: application/json\ndate: ' + date;
  const signature = createHmac('sha256', accessKeySecret).update(raw).digest('base64');
  return { Accept: 'application/json', Date: date, ...(orgId && { 'X-JMS-ORG': orgId }),
    Authorization: 'Signature keyId="' + accessKeyId + '",algorithm="hmac-sha256",headers="(request-target) accept date",signature="' +
      signature + '"' };
}

export async function execKokoSsh(args: {
  host: string; port: number; username: string; password: string; command: string; timeoutMs: number; hostKey?: string;
}): Promise<{ exitCode: number; output: string }> {
  const { host, port, username, password, command, timeoutMs, hostKey } = args;
  if (!/^[\w.:][\w.:-]*$/.test(host) || !/^JMS-[\w-]+$/.test(username) || !password ||
      !Number.isInteger(port) || port < 1 || port > 65535 || /[\r\n]/.test(hostKey ?? '')) throw Error('INVALID_SSH_TARGET');
  const dir = mkdtempSync(join(tmpdir(), 'detent-koko-'));
  try {
    const ask = join(dir, 'askpass.sh'), known = join(dir, 'known_hosts');
    writeFileSync(ask, '#!/bin/sh\nprintf "%s\\n" "$JMS_PASSWORD"\n', { mode: 0o700 });
    if (hostKey) writeFileSync(known, (port === 22 ? host : '[' + host + ']:' + port) + ' ' + hostKey + '\n', { mode: 0o600 });
    const options = ['PreferredAuthentications=password', 'PubkeyAuthentication=no', 'KbdInteractiveAuthentication=no',
      'NumberOfPasswordPrompts=1', 'ConnectTimeout=10', 'GlobalKnownHostsFile=/dev/null',
      'UserKnownHostsFile=' + (hostKey ? known : '/dev/null'), 'StrictHostKeyChecking=' + (hostKey ? 'yes' : 'no')];
    return await new Promise<{ exitCode: number; output: string }>((resolve, reject) => {
      execFile('/usr/bin/ssh', ['-F', '/dev/null', '-n', ...options.flatMap(o => ['-o', o]), '-p', String(port),
        username + '@' + host, command], { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 1 << 20,
        env: { DISPLAY: 'detent:0', SSH_ASKPASS: ask, SSH_ASKPASS_REQUIRE: 'force', JMS_PASSWORD: password } },
      (error, stdout, stderr) => {
        if (error && (typeof error.code !== 'number' || error.code === 255 || error.killed)) return reject(Error('SSH_UNCERTAIN'));
        resolve({ exitCode: Number(error?.code ?? 0), output: redactOutbound(stdout + stderr, [password]) });
      });
    });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

const id = z.string().regex(/^[\w-]{1,128}$/);
const row = z.record(z.string(), z.unknown());
type Row = z.infer<typeof row>;
const rows = (data: unknown) => z.array(row).parse(Array.isArray(data) ? data : row.parse(data).results);
const taskId = (data: Row) => id.parse(data.task_id || data.taskId || data.id);
const instantTask = (data: Row) => id.parse(data.task_id ?? data.taskId);
const unsafe = /[;&|`$><\r\n\0]/;
function apiV4(config: JumpServerConfig) {
  const { baseUrl, accessKeyId, accessKeySecret, readToken, orgId, fetch: send = fetch, timeoutMs = 8000 } = config;
  if (!baseUrl || !isPermittedServiceOrigin(baseUrl) || !readToken?.trim() && !(accessKeyId?.trim() && accessKeySecret?.trim()))
    throw Error('INVALID_JUMPSERVER');
  const base = baseUrl.replace(/\/(?:api\/v1\/?)?$/, '') + '/api/v1/';
  async function call(path: string, body?: Row | FormData, raw = false) {
    const url = new URL(base + path);
    const method = body ? 'POST' : 'GET';
    const auth = accessKeyId && accessKeySecret ? signJumpServerRequest({ accessKeyId, accessKeySecret, orgId,
      method, pathWithQuery: url.pathname + url.search }) : { Authorization: 'Bearer ' + readToken,
      Accept: 'application/json', ...(orgId && { 'X-JMS-ORG': orgId }) };
    const form = body instanceof FormData;
    const response = await send(url.href, { method, headers: { ...auth, ...(body && !form && { 'Content-Type': 'application/json' }) },
      body: form ? body : body && JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(timeoutMs) })
      .catch(() => { throw Error('JMS_UNAVAILABLE'); });
    if (!response.ok) {
      await response.body?.cancel();
      if (!body && response.status === 404) return;
      throw Error([401, 403].includes(response.status) ? 'JMS_DENIED' : 'JMS_UNAVAILABLE');
    }
    const content = (await responseBytes(response, 4 << 20)).toString();
    if (raw) return content;
    try { return JSON.parse(content) as unknown; } catch { throw Error('INVALID_JMS_RESPONSE'); }
  }
  const post = async (path: string, data: Row | FormData) => row.parse(await call(path, data));
  const detail = async (task: string) => row.parse(await call('ops/job-execution/task-detail/' + id.parse(task) + '/'));
  const koko = config.shellTransport === 'koko' || config.shellTransport !== 'adhoc' && !!config.kokoHost;
  async function shell(asset: string, account: string, command: string, check?: () => Promise<void>) {
    if (!koko) {
      await check?.();
      const job = await post('ops/jobs/', { type: 'adhoc', module: 'shell', args: command, assets: [asset],
        runas: account, runas_policy: 'skip', is_periodic: false, instant: true });
      return { taskId: instantTask(job) };
    }
    if (!config.kokoHost) throw Error('KOKO_UNCONFIGURED');
    const token = await post('authentication/connection-token/', { asset, account, protocol: 'ssh', connect_method: 'ssh_client' });
    const password = z.string().min(1).parse(token.value ?? token.password ?? token.token);
    await check?.();
    const result = await (config.sshRunner ?? execKokoSsh)({ host: config.kokoHost, port: config.kokoPort ?? 2222,
      username: 'JMS-' + id.parse(token.id), password, command, timeoutMs, hostKey: config.kokoHostKey });
    return { exitCode: result.exitCode, output: redactOutbound(result.output, [password]) };
  }
  return { call, post, detail, shell };
}

function statusOf(data: Row) {
  const status = typeof data.status === 'object' && data.status ? row.parse(data.status).value : data.status;
  return typeof status === 'string' ? status.toLowerCase() : '';
}
const pending = (state: string) => ['', 'pending', 'running', 'waiting', 'queued', 'starting'].includes(state);

async function inspectV4(config: JumpServerConfig, limits: Limits, input?: { asset: string; command: string }) {
  const { baseUrl, readToken, accessKeyId, accessKeySecret, commands, allowPrefixes, allowedAssets, blockedAssets } = config;
  const source = input?.asset ?? 'assets';
  if (!baseUrl?.trim() || !(readToken?.trim() || accessKeyId?.trim() && accessKeySecret?.trim()))
    return observation('jumpserver', source, 'unconfigured', '未配置 JumpServer 只读身份');
  const allowed = (asset: string) => id.safeParse(asset).success && !blockedAssets?.includes(asset) &&
    (!allowedAssets || allowedAssets.includes(asset));
  const denied = () => observation('jumpserver', source, 'unauthorized', '资产或命令未获授权');
  const secrets = [readToken ?? '', accessKeySecret ?? ''];
  try {
    const timeoutMs = Math.min(config.timeoutMs ?? limits.timeoutMs, limits.timeoutMs);
    const transport = input && config.inspectChannels?.[input.asset] === 'job_center' ? 'adhoc' : config.shellTransport;
    const api = apiV4({ ...config, timeoutMs, shellTransport: transport });
    if (input && (!allowed(input.asset) || !input.command.trim() || unsafe.test(input.command) ||
        !(commands?.includes(input.command) || allowPrefixes?.some(p => p.trim() &&
          (input.command === p.trim() || input.command.startsWith(p.trim() + ' ')))))) return denied();
    if (!input || !allowedAssets) {
      const items = rows(await api.call('perms/users/self/assets/?limit=100'))
        .filter(item => item.is_active !== false && typeof item.id === 'string' && allowed(item.id));
      if (!input) {
        const assets = items.slice(0, limits.maxRows).map(({ id, name, address, platform, labels }) => ({ id, name, address, platform, labels }));
        const data = JSON.parse(JSON.stringify({ assets, commands: commands ?? allowPrefixes ?? [] }, (_, v) =>
          typeof v === 'string' ? redactOutbound(v, secrets, true) : v));
        let truncated = assets.length < items.length || items.length === 100;
        while (data.assets.length && Buffer.byteLength(JSON.stringify(data)) > limits.maxBytes) { data.assets.pop(); truncated = true; }
        return observation('jumpserver', source, 'ok', '当前可读资产', { data, truncated });
      }
      if (!items.some(item => item.id === input.asset)) return denied();
    }
    const result = await api.shell(input.asset, config.readonlyAccount || 'ops', input.command);
    let output = result.output;
    if (result.taskId) {
      const deadline = Date.now() + timeoutMs;
      let status = statusOf(await api.detail(result.taskId));
      while (pending(status) && Date.now() < deadline) {
        await delay(100);
        status = statusOf(await api.detail(result.taskId));
      }
      if (status !== 'success') throw Error('JOB_INCOMPLETE');
      const data = await api.call('ops/job-execution/result/' + result.taskId + '/', undefined, true) ??
        await api.call('ops/ansible/job-execution/' + result.taskId + '/log/', undefined, true);
      output = z.string().parse(data);
    } else if (result.exitCode !== 0) throw Error('SSH_FAILED');
    return observation('jumpserver', source, 'ok', '只读命令结果', bounded(redactOutbound(output!, secrets), limits));
  } catch (error) {
    if (error instanceof Error && error.message === 'JMS_DENIED') return denied();
    return observation('jumpserver', source, 'unavailable', '无法核实资产或命令结果');
  }
}

export const jumpserverV4Action = z.strictObject({
  kind: z.literal('jumpserver_v4'), channel: z.enum(['job_center', 'shell']),
  inspectChannel: z.enum(['job_center', 'shell']).optional(), ref: refName.optional(),
  mode: z.enum(['template_job', 'playbook_job', 'command_job', 'shell_command']),
  assetIds: z.array(id).nonempty().refine(ids => new Set(ids).size === ids.length),
  account: z.string().regex(/^[\w@.-]{1,128}$/), fields: fields.optional(), jobTemplateId: id.optional(),
  projectId: z.int().positive().optional(), commitSha: commit.optional(), playbookPath: z.string().refine(isValidRepoPath).optional(),
  command: z.string().min(1).max(8192).optional(), extraVars: z.record(id, z.union([z.string(), z.number(), z.boolean()])).optional(),
  shellTransport: z.enum(['auto', 'koko', 'adhoc']).optional(),
}).refine(a => (a.channel === 'shell') === (a.mode === 'shell_command') &&
  (a.mode !== 'template_job' || !!a.jobTemplateId) &&
  (!['playbook_job', 'command_job'].includes(a.mode) || !!a.projectId && !!(a.commitSha || a.ref)) &&
  (a.mode !== 'playbook_job' || !!a.playbookPath) &&
  (!['shell_command', 'command_job'].includes(a.mode) || !!a.command?.trim()));

type Action = z.infer<typeof jumpserverV4Action>;
function renderCommand(pattern: string, values: Record<string, unknown>) {
  const rendered = pattern.replace(/\{\{(\w+)\}\}|\{(\w+)\}/g, (_, double, single) => {
    const key = double ?? single;
    if (!Object.hasOwn(values, key)) throw Error('MISSING_ARGUMENT');
    return z.string().regex(/^[a-zA-Z0-9._:/=-]{1,200}$/).parse(String(values[key]));
  });
  if (unsafe.test(rendered) || /[{}]/.test(rendered)) throw Error('UNSAFE_COMMAND');
  return rendered;
}

export function jumpserverV4Plan(action: Action, input: unknown, state?: unknown): Plan {
  const a = jumpserverV4Action.parse(action);
  if (a.ref && !a.commitSha) a.commitSha = commit.parse(row.parse(state).commitSha);
  const args = row.parse(input);
  const candidate = a.ref && args.commitSha !== undefined ? { commitSha: commit.parse(args.commitSha) } : undefined;
  if (candidate && candidate.commitSha !== a.commitSha) throw Error('INVALID_BASELINE');
  const values = parameters(a.fields ?? {}, candidate ? Object.fromEntries(Object.entries(args).filter(([k]) => k !== 'commitSha')) : args);
  if (Object.hasOwn(values, 'jms_external_key')) throw Error('RESERVED_PARAMETER');
  const command = a.command && renderCommand(a.command, values);
  return { payload: { ...a, parameters: values, command, candidate }, units: a.assetIds.length,
    impact: '通过 JumpServer ' + a.channel + ' 在 ' + a.assetIds.length + ' 台资产执行 ' + a.mode + '。' };
}

type Options = LocalOptions & JumpServerConfig & {
  selectedSha?: string;
  baseUrl: string; writeToken?: string; gitlabBaseUrl?: string; gitlabReadToken?: string;
};
async function playbook(options: Options, action: Action, command: string | undefined) {
  const { gitlabBaseUrl, gitlabReadToken, fetch: send = fetch } = options;
  if (!gitlabBaseUrl || !isPermittedServiceOrigin(gitlabBaseUrl) || !gitlabReadToken?.trim()) throw Error('INVALID_REPO_SOURCE');
  const url = gitlabBaseUrl.replace(/\/(?:api\/v4\/?)?$/, '') + '/api/v4/projects/' + action.projectId +
    '/repository/archive.zip?sha=' + action.commitSha;
  const res = await send(url, { method: 'GET', mode: 'same-origin', redirect: 'error', signal: AbortSignal.timeout(30000),
    headers: { 'PRIVATE-TOKEN': gitlabReadToken } });
  if (res.status !== 200) throw Error('ARCHIVE_UNAVAILABLE');
  const repo = extractZipArchive(await responseBytes(res, 64 << 20), 64 << 20, true);
  if (!repo.size) throw Error('EMPTY_ARCHIVE');
  const entries = new Map<string, Uint8Array>();
  for (const [path, bytes] of repo) {
    if (!isValidRepoPath(path)) throw Error('INVALID_REPO_PATH');
    entries.set(action.mode === 'playbook_job' ? path : 'repo/' + path, bytes);
  }
  if (action.mode === 'playbook_job') {
    const path = action.playbookPath;
    if (!path || !repo.has(path) || /[{}]/.test(path)) throw Error('MISSING_PLAYBOOK');
    const dir = path.slice(0, path.lastIndexOf('/') + 1);
    if (dir) for (const [key, bytes] of repo) {
      if (/^(roles|group_vars|host_vars)\//.test(key) && !entries.has(dir + key)) entries.set(dir + key, bytes);
    }
    if (path !== 'main.yml') entries.set('main.yml', Buffer.from(JSON.stringify([{ import_playbook: path }]) + '\n'));
  } else {
    if (!command) throw Error('INVALID_JOB_SCRIPT');
    entries.set('job.sh', Buffer.from('#!/bin/sh\nset -eu\n' + command + '\n'));
    const dir = '{{ detent_job_dir.path }}';
    entries.set('main.yml', Buffer.from(JSON.stringify([{ hosts: 'all', gather_facts: false, tasks: [
      { 'ansible.builtin.tempfile': { state: 'directory' }, register: 'detent_job_dir' },
      { block: [
        { 'ansible.builtin.copy': { src: 'repo/', dest: dir + '/repo/' } },
        { 'ansible.builtin.copy': { src: 'job.sh', dest: dir + '/job.sh', mode: '0600' } },
        { 'ansible.builtin.command': { argv: ['/bin/sh', dir + '/job.sh'], chdir: dir + '/repo' } },
      ], always: [{ 'ansible.builtin.file': { path: dir, state: 'absent' } }] },
    ] }]) + '\n'));
  }
  const form = new FormData();
  form.set('scope', 'private');
  form.set('name', 'detent-' + crypto.randomUUID());
  form.set('path', new Blob([Uint8Array.from(buildZipArchive(entries))], { type: 'application/zip' }), 'playbook.zip');
  return form;
}

type Outcomes = NonNullable<Evidence['perTarget']>;
function settleHosts(effectId: string, requestDigest: string, perTarget: Outcomes): Evidence | undefined {
  const results = Object.values(perTarget);
  const applied = results.filter(v => v === 'applied').length;
  if (applied === 0 && results.includes('unknown')) return;
  return { effectId, requestDigest, applied, result: applied ? 'applied' : 'rejected',
    ...(applied > 0 && applied < results.length && { detail: 'PARTIAL_HOSTS', perTarget }) };
}

function hostResults(data: Row, assets: string[]): Outcomes | undefined {
  const status = statusOf(data);
  if (pending(status) || !['success', 'failed', 'failure', 'error', 'partial', 'timeout', 'canceled', 'cancelled'].includes(status)) return;
  const summary = row.parse(data.summary ?? {});
  const hosts = (...keys: string[]) => new Set(keys.flatMap(key => {
    const value = summary[key];
    if (Array.isArray(value)) return z.array(z.string()).parse(value);
    return value && typeof value === 'object' ? Object.keys(value) : [];
  }));
  const ok = hosts('ok', 'success'), failed = hosts('failures', 'failed', 'dark', 'unreachable'), skipped = hosts('skipped');
  for (const host of [...failed, ...skipped]) ok.delete(host);
  const known = [...new Set([...ok, ...failed, ...skipped])];
  if (known.length > assets.length) return;
  // Ansible can key the recap by inventory name instead of asset UUID. Never invent a host mapping.
  const names = known.some(host => !assets.includes(host)) ? known : assets;
  if (names.length !== assets.length) return;
  return Object.fromEntries(names.map(host => [host, failed.has(host) ? 'failed' : skipped.has(host) ? 'skipped' :
    ok.has(host) || status === 'success' ? 'applied' : 'failed']));
}

export function jumpserverV4Target(options: Options): Target {
  const a = jumpserverV4Action.parse(options.policy.action);
  const { mode, assetIds, account, jobTemplateId } = a;
  if (assetIds.some(asset => options.blockedAssets?.includes(asset) ||
      options.allowedAssets && !options.allowedAssets.includes(asset))) throw Error('UNAUTHORIZED_ASSET');
  if (options.writeToken && options.readToken === options.writeToken) throw Error('REUSED_KEY');
  if (!options.writeToken?.trim() && !(options.accessKeyId && options.accessKeySecret)) throw Error('WRITE_IDENTITY_REQUIRED');
  const api = apiV4({ ...options, readToken: options.writeToken, shellTransport: a.shellTransport ?? options.shellTransport });
  const reader = apiV4({ ...options, readToken: options.readToken ?? options.writeToken,
    ...(options.readToken && { accessKeyId: undefined, accessKeySecret: undefined }) });
  type Task = { taskId: string; requestDigest: string };
  const target = sealedTarget<{ assetIds: string[] }>(options, {
    async read() {
      let commitSha = a.commitSha ?? options.selectedSha;
      if (a.ref && !commitSha) {
        const { gitlabBaseUrl, gitlabReadToken } = options;
        if (!gitlabBaseUrl || !isPermittedServiceOrigin(gitlabBaseUrl) || !gitlabReadToken) throw Error('INVALID_REPO_SOURCE');
        const response = await (options.fetch ?? fetch)(gitlabBaseUrl.replace(/\/(?:api\/v4\/?)?$/, '') +
          '/api/v4/projects/' + a.projectId + '/repository/commits/' + encodeURIComponent(a.ref),
        { redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'PRIVATE-TOKEN': gitlabReadToken } });
        if (!response.ok) throw Error('INVALID_REPO_SOURCE');
        commitSha = commit.parse(JSON.parse((await responseBytes(response, 2 << 20)).toString()).id);
      }
      const state = { commitSha, assetIds, channel: a.channel, mode, account, policyDigest: digest(a),
        destination: digest([options.baseUrl, options.orgId, options.kokoHost, options.kokoPort, options.kokoHostKey,
          a.shellTransport ?? options.shellTransport, options.gitlabBaseUrl]) };
      return { contract: 'detent-cas-v1', state, version: digest(state), stopVerified: true,
        stop: '暂停新作业，在 JumpServer 查证已发任务与各资产结果' };
    },
    async prepare(r, live) {
      const { effectId } = r;
      const requestDigest = digest(r);
      const { parameters, candidate } = row.parse(r.payload);
      const values = row.parse(parameters);
      // A delegated request may restate the live SHA but cannot select an older tree.
      const plan = jumpserverV4Plan(a, { ...values, ...row.optional().parse(candidate) }, live.state);
      const { command } = plan.payload as { command?: string };
      if (digest(r.payload) !== digest(plan.payload)) return;
      const secrets = [options.writeToken, options.readToken, options.gitlabReadToken, options.accessKeySecret, options.signingKey];
      if (secrets.some(k => k && JSON.stringify(r.payload).includes(k))) return;
      const form = mode === 'command_job' || mode === 'playbook_job' ? await playbook(options, { ...a, commitSha: row.parse(live.state).commitSha as string }, command) : undefined;
      return { plan, record: { assetIds }, async execute(check, seals) {
        await check();
        if (mode === 'shell_command') {
          for (const asset of assetIds) {
            await check();
            const result = await api.shell(asset, account, command!, check);
            const key = digest([effectId, asset]) + '.task';
            seals.put(key, { requestDigest, ...(result.taskId ? { taskId: result.taskId } :
              { outcome: result.exitCode === 0 ? 'applied' : 'failed' }) });
          }
          return;
        }
        let run: Row;
        if (mode === 'template_job') {
          run = await api.post('ops/job-executions/', { job: jobTemplateId, parameters: { jms_external_key: effectId, ...values } });
        } else {
          const uploaded = await api.post('ops/playbooks/', form!);
          const extraVars = { ...a.extraVars, ...values };
          const instant = !Object.keys(extraVars).length;
          await check();
          const job = await api.post('ops/jobs/', { type: 'playbook', playbook: id.parse(uploaded.id), assets: assetIds,
            runas: account, runas_policy: 'skip', is_periodic: false, instant, ...(!instant && { name: 'detent-' + effectId }) });
          if (instant) run = { task_id: instantTask(job) };
          else {
            await check();
            run = await api.post('ops/job-executions/', { job: id.parse(job.id), parameters: extraVars });
          }
        }
        seals.put(effectId + '.task', { taskId: taskId(run), requestDigest });
      } };
    },
    async reconcile(effectId, { requestDigest, assetIds: assets }, seals) {
      if (mode === 'shell_command') {
        const results: Outcomes = Object.create(null);
        for (const asset of assets) {
          const key = digest([effectId, asset]) + '.task';
          if (!seals.has(key)) { results[asset] = 'unknown'; continue; }
          const proof = seals.get<Task & { outcome?: 'applied' | 'failed' }>(key);
          if (proof.requestDigest !== requestDigest) return;
          if (proof.outcome) results[asset] = proof.outcome;
          else {
            const outcome = hostResults(await reader.detail(proof.taskId), [asset]);
            if (!outcome) return;
            results[asset] = Object.values(outcome)[0];
          }
        }
        return settleHosts(effectId, requestDigest, results);
      }
      const key = effectId + '.task';
      let execution: Row | undefined, task: string;
      if (seals.has(key)) {
        const saved = seals.get<Task>(key);
        if (saved.requestDigest !== requestDigest) return;
        task = saved.taskId;
        if (mode === 'template_job') {
          const data = await reader.call('ops/job-executions/' + id.parse(task) + '/');
          if (data) execution = row.parse(data);
        }
      } else {
        if (mode !== 'template_job') return;
        const runs = rows(await reader.call('ops/job-executions/?job=' + jobTemplateId + '&limit=50'));
        const matches = runs.filter(run => row.safeParse(run.parameters).data?.jms_external_key === effectId ||
          run.jms_external_key === effectId);
        if (matches.length !== 1) return;
        execution = matches[0];
        task = taskId(execution);
        if (!seals.has(key)) seals.put(key, { taskId: task, requestDigest });
      }
      const data = await reader.call('ops/job-execution/task-detail/' + id.parse(task) + '/') ?? execution;
      if (!data) return;
      const results = hostResults(row.parse(data), assets);
      if (results) return settleHosts(effectId, requestDigest, results);
    },
  });
  if (a.ref && !options.policy.delegatedAutoApprove) target.forCandidate = input => {
    if (input === undefined || row.parse(input).commitSha === undefined) return target;
    const selectedSha = commit.parse(row.parse(input).commitSha);
    return jumpserverV4Target({ ...options, selectedSha });
  };
  return target;
}

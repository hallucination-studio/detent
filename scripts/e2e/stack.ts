import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { bootstrap as installHub } from '../bootstrap.js';
import { createInfraRunner, infraFromState, resolveInfraTarget, workspaceEnv, type InfraRunner } from './infra.js';
import { ensureMembers, fixedAccounts } from './live-gitlab.js';
import { gitlabApi, projectActions } from './gitlab-driver.js';

const envPath = fileURLToPath(new URL('../../.env.e2e', import.meta.url));
export const STACK_STATE_PATH = '/tmp/detent-real-e2e-stack.json';
export interface RealE2EStackState {
  mode: 'local' | 'remote';
  remote?: { ssh: string; host: string; dir: string };
  bindHost: string;
  localDetentUrl: string;
  detentPublicUrl: string;
  hubGroupId: number;
  hubGroupPath: string;
  hubProjectId: number;
  hubProjectPath: string;
  botUserId: number;
  botUsername: string;
  botToken: string;
  webhookSecret: string;
  customMcpToken: string;
  gitlabUrl: string;
  gitlabAdminToken: string;
  jumpserverUrl: string;
  jumpserverAccessKeyId: string;
  jumpserverAccessKeySecret: string;
  mysql: { host: string; port: number; user: string; password: string; database: string };
  targetAssetName: string;
  targetAssetAddress: string;
  targetAssetId: string;
  preAssetId: string;
  stagingAssetId: string;
  targetContainerName: string;
}


const target = 'target-node-01';
const targetContainer = 'detent-e2e-' + target;

export const clusterAccess = '发布机通过 Kubernetes API 访问 K3s 服务。HTTP 复验在发布机运行 kubectl get --raw ' +
  '"/api/v1/namespaces/<namespace>/services/<service>:<port>/proxy/<path>"。命名空间、Service 端口和健康路径从实际部署配置与应用约定读取。';

export function stackEnvironments(owner?: string) {
  const ownership = owner ? { owner } : {};
  return {
    pre: { match: ['label:env:pre'], approver_tier: 'standard', ...ownership },
    prod: { match: ['label:env:prod'], approver_tier: 'prod', ...ownership },
  };
}

export function loadStackState(): RealE2EStackState {
  return JSON.parse(readFileSync(STACK_STATE_PATH, 'utf8'));
}

export function resetTargetNode(state: RealE2EStackState): void {
  infraFromState(state).composeSync(['exec', '-T', target, 'detent-target', 'reset-config'], { timeout: 15_000 });
}

const gitlabBootstrap = `
ApplicationSetting.current.update!(
  allow_local_requests_from_web_hooks_and_services: true,
  outbound_local_requests_whitelist: (%w[host.docker.internal 127.0.0.1 localhost] + [ENV.fetch("DETENT_CALLBACK_HOST")]).uniq
)
root = User.find_by!(username: 'root')
root.with_lock do
  pat = root.personal_access_tokens.active.find_or_create_by!(name: 'detent-e2e-admin') do |record|
    record.scopes = [:api, :sudo, :create_runner]
    record.expires_at = 1.month.from_now.to_date
  end
  # GitLab stores only a digest. Derive this fixture's token from this installation's
  # private Rails key and token ID so losing the host state file needs no rotation.
  secret = Rails.application.key_generator.generate_key("detent-e2e-admin/#{pat.id}", 32).unpack1('H*')
  value = PersonalAccessToken.token_prefix + secret
  pat.set_token(value)
  pat.scopes = [:api, :sudo, :create_runner]
  pat.save! if pat.changed?
  puts "DETENT_STATE=" + {token: value}.to_json
end
`;

const jumpserverBootstrap = `
import json
from django.db import transaction
from accounts.models import Account
from assets.models import Host, Node, Platform, Protocol
from authentication.models import AccessKey
from labels.models import Label
from orgs.utils import set_to_default_org
from perms.const import ActionChoices
from perms.models import AssetPermission
from users.models import User

def provision_host(name, address, platform, node, labels):
    host, _ = Host.objects.update_or_create(name=name, defaults={
        "address": address, "platform": platform, "is_active": True,
    })
    host.nodes.set([node])
    # v4 stores LabeledResource rows against the parent Asset.
    host.res_labels.exclude(label__in=labels).delete()
    for label in labels:
        host.res_labels.get_or_create(label=label)
    Protocol.objects.update_or_create(asset=host, name="ssh", defaults={"port": 22})
    Account.objects.update_or_create(asset=host, username="ops", name="ops", defaults={
        "secret": "detent-e2e-ops", "secret_type": "password", "is_active": True,
    })
    return host

set_to_default_org()
with transaction.atomic():
    admin = User.objects.select_for_update().get(username="admin")
    key = AccessKey.objects.filter(user=admin, is_active=True).first()
    if key is None:
        key = AccessKey.objects.create(user=admin)
    prod_node = Node.create_node_by_full_value("/DEFAULT/prod/app")
    pre_node = Node.create_node_by_full_value("/DEFAULT/pre/app")
    staging_node = Node.create_node_by_full_value("/DEFAULT/staging/app")
    env_prod, _ = Label.objects.get_or_create(name="env", value="prod")
    env_pre, _ = Label.objects.get_or_create(name="env", value="pre")
    env_staging, _ = Label.objects.get_or_create(name="env", value="staging")
    svc_kafka, _ = Label.objects.get_or_create(name="service", value="demo-kafka")
    linux = Platform.objects.get(name="Linux")
    host = provision_host("target-node-01", "target-node-01", linux, prod_node, [env_prod, svc_kafka])
    pre_host = provision_host("pre-node-01", "target-node-01", linux, pre_node, [env_pre, svc_kafka])
    staging_host = provision_host("staging-node-01", "127.0.0.2", linux, staging_node, [env_staging, svc_kafka])
    perm, _ = AssetPermission.objects.update_or_create(name="detent-e2e-perm", defaults={
        "accounts": ["ops"], "protocols": ["ssh"], "is_active": True,
        "actions": ActionChoices.connect | ActionChoices.upload | ActionChoices.download,
    })
    perm.users.set([admin])
    perm.nodes.set([prod_node, pre_node, staging_node])
    perm.assets.set([host, pre_host, staging_host])
print("DETENT_STATE=" + json.dumps({
    "accessKeyId": str(key.id), "accessKeySecret": key.secret,
    "targetAssetId": str(host.id), "preAssetId": str(pre_host.id), "stagingAssetId": str(staging_host.id),
}))
`;

function bootstrap(infra: InfraRunner, args: string[], input: string, keys: string[]): Record<string, string> {
  const output = infra.composeSync(['exec', '-T', ...args], { input, timeout: 180_000 });
  const record = output.split('\n').find(line => line.startsWith('DETENT_STATE='));
  if (!record) throw Error(`${args[0]} bootstrap returned no credentials`);
  const credentials = JSON.parse(record.slice('DETENT_STATE='.length));
  for (const key of keys) {
    if (typeof credentials?.[key] !== 'string' || !credentials[key]) throw Error(`Missing ${args[0]} ${key}`);
  }
  return credentials;
}

export function publishedPort(infra: InfraRunner, service: string, containerPort: number, expectedBindHost: string) {
  const bindings = infra.composeSync(['port', service, String(containerPort)], { timeout: 10000 });
  for (const line of bindings.trim().split(/\r?\n/)) {
    const index = line.lastIndexOf(':');
    if (line.slice(0, index) !== expectedBindHost) continue;
    const port = Number(line.slice(index + 1));
    if (Number.isInteger(port) && port > 0 && port <= 65535) return port;
  }
  throw Error('Missing ' + expectedBindHost + ' port binding for ' + service);
}

function checkGitlabContainer(infra: InfraRunner) {
  const state = infra.composeSync(['ps', '--all', '--format', '{{.Service}} {{.State}}', 'gitlab'], { timeout: 10_000 }).trim();
  if (state === 'gitlab exited' || state === 'gitlab dead') {
    throw Error(`GitLab container failed during startup (${state}). Inspect the GitLab compose logs`);
  }
}

async function waitFor(name: string, seconds: number, check: () => Promise<void> | void, checkContainer?: () => void) {
  const deadline = Date.now() + seconds * 1000;
  for (;;) {
    checkContainer?.();
    try {
      await check();
      return;
    } catch (error) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw Error(`${name} did not become ready within ${seconds}s: ${error}`);
      await delay(Math.min(2000, remaining));
    }
  }
}

async function get(url: string, headers?: Record<string, string>) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000), redirect: 'error' });
  if (response.status !== 200) {
    await response.body?.cancel();
    throw Error(`GET ${url} returned HTTP ${response.status}`);
  }
  return response;
}

async function checkJumpserverHealth(url: string) {
  const health = await (await get(url + '/api/health/')).json();
  if (!health.status) throw Error('JumpServer database or Redis health check failed');
}

async function checkMysql(mysql: RealE2EStackState['mysql']) {
  const db = await createConnection({ ...mysql, connectTimeout: 5000 });
  try {
    await db.query({ sql: 'SELECT 1', timeout: 5000 });
  } finally {
    await db.end();
  }
}

async function checkGitlab(state: RealE2EStackState) {
  const response = await get(state.gitlabUrl + '/api/v4/user', { 'PRIVATE-TOKEN': state.gitlabAdminToken });
  if ((await response.json()).username !== 'root') throw Error('GitLab token did not authenticate as root');
}

async function ensureRunner(infra: InfraRunner, url: string, adminToken: string) {
  const exec = ['exec', '-T', 'gitlab-runner', 'sh', '-ec'];
  const configured = infra.composeSync([...exec,
    `config=/etc/gitlab-runner/config.toml
     if [ -f "$config" ]; then awk '$1 == "[[runners]]" { print "registered"; exit }' "$config"; fi`],
  { timeout: 10000 }).trim();
  if (configured) return;

  const api = gitlabApi(url, adminToken);
  const runner = await api.json<{ id: number; token: string }>('/user/runners', 'POST', {
    runner_type: 'instance_type', description: 'Detent E2E shell runner', run_untagged: true,
  });
  try {
    // Pass the credential on stdin, keeping docker arguments and failure diagnostics secret-free.
    infra.composeSync([...exec, 'read -r CI_SERVER_TOKEN; export CI_SERVER_TOKEN; exec gitlab-runner register ' +
      '--non-interactive --url http://gitlab --clone-url http://gitlab --executor shell --shell sh'],
    { input: runner.token + '\n', timeout: 30000 });
  } catch (error) {
    await api.request('/runners/' + runner.id, 'DELETE');
    throw error;
  }
}

async function jumpserverRequest(state: RealE2EStackState, path: string) {
  const method = 'get';
  const date = new Date().toUTCString();
  const signature = createHmac('sha256', state.jumpserverAccessKeySecret)
    .update(`(request-target): ${method} ${path}\naccept: application/json\ndate: ${date}`).digest('base64');
  const response = await fetch(state.jumpserverUrl + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(15000),
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Date: date,
    Authorization: `Signature keyId="${state.jumpserverAccessKeyId}",algorithm="hmac-sha256",headers="(request-target) accept date",signature="${signature}"`,
    },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw Error(method + ' ' + path + ' returned HTTP ' + response.status);
  }
  return response.json();
}

async function permissionRows<T>(state: RealE2EStackState, resource: 'assets' | 'nodes'): Promise<T[]> {
  const path = '/api/v1/perms/users/self/' + resource + '/';
  const data = await jumpserverRequest(state, path);
  const rows = Array.isArray(data) ? data : data.results;
  if (!Array.isArray(rows)) throw Error('Unexpected JumpServer response for ' + path);
  return rows;
}

async function checkAsset(state: RealE2EStackState) {
  type Asset = { id: string; name: string; address: string; labels: { name: string; value: string }[] };
  const [nodes, assets] = await Promise.all([
    permissionRows<{ full_value: string }>(state, 'nodes'), permissionRows<Asset>(state, 'assets'),
  ]);
  for (const [env, name, address, id] of [
    ['prod', state.targetAssetName, state.targetAssetAddress, state.targetAssetId],
    ['pre', 'pre-node-01', 'target-node-01', state.preAssetId],
    ['staging', 'staging-node-01', '127.0.0.2', state.stagingAssetId],
  ]) {
    const path = '/DEFAULT/' + env + '/app';
    if (!nodes.some(node => node.full_value === path)) throw Error('Missing authorized JumpServer node ' + path);
    const asset = assets.find(a => a.id === id && a.name === name && a.address === address);
    if (!asset) throw Error('Missing authorized JumpServer asset ' + name);
    for (const [key, value] of [['env', env], ['service', 'demo-kafka']]) {
      if (!asset.labels?.some(label => label.name === key && label.value === value))
        throw Error(`JumpServer asset ${name} lacks label ${key}:${value}`);
    }
  }
}

function checkServices(infra: InfraRunner) {
  const rows = infra.composeSync(['ps', '--status', 'running', '--format', '{{.Service}} {{.Health}}'],
    { timeout: 10_000 }).trim().split('\n');
  const running = new Set(rows.map(row => row.split(' ')[0]));
  for (const service of ['gitlab', 'gitlab-runner', 'mysql', 'jms-postgres', 'jms-redis', 'jms-core', 'k3s', 'jms-celery', target]) {
    if (!running.has(service)) throw Error(service + ' is not running');
  }
  for (const service of ['k3s', 'jms-celery', target]) {
    if (!rows.includes(service + ' healthy')) throw Error(service + ' is not healthy');
  }
}

async function up() {
  const local = workspaceEnv();
  const config = await resolveInfraTarget(process.env, process.argv.slice(3), local);
  const infra = createInfraRunner(config);
  await infra.syncAssets();
  infra.composeSync(['up', '-d', '--build'], { stream: true });
  const gitlabUrl = 'http://' + config.host + ':' + publishedPort(infra, 'gitlab', 80, config.bindHost);
  const jumpserverUrl = 'http://' + config.host + ':' + publishedPort(infra, 'jms-core', 8080, config.bindHost);
  const mysql = { host: config.host, port: publishedPort(infra, 'mysql', 3306, config.bindHost), user: 'detent',
    password: 'detent-e2e-mysql', database: 'detent' };

  console.log('Waiting for MySQL, GitLab, JumpServer, K3s and the managed host.');
  await Promise.all([
    waitFor('MySQL', 120, async () => {
      // The first caching_sha2_password login needs a trusted transport. Authenticate
      // over the container socket before checking the published port with mysql2.
      infra.composeSync(['exec', '-T', 'mysql', 'sh', '-ec',
        'MYSQL_PWD="$MYSQL_PASSWORD" mysql --protocol=socket --user="$MYSQL_USER" --database="$MYSQL_DATABASE" --execute="SELECT 1"'],
      { timeout: 5000 });
      await checkMysql(mysql);
    }),
    waitFor('GitLab', 360, async () => {
      // The sign-in page is reachable from the host even when monitoring endpoints are IP restricted.
      await (await get(gitlabUrl + '/users/sign_in')).body?.cancel();
    }, () => checkGitlabContainer(infra)),
    waitFor('JumpServer', 240, () => checkJumpserverHealth(jumpserverUrl)),
    waitFor('K3s, JumpServer worker and managed host', 240, () => checkServices(infra)),
  ]);

  console.log('Provisioning the GitLab token and JumpServer asset permission.');
  const gitlab = bootstrap(infra, ['-e', 'DETENT_CALLBACK_HOST=' + new URL(config.detentPublicUrl).hostname, 'gitlab', 'gitlab-rails', 'runner', '-'], gitlabBootstrap, ['token']);
  await ensureRunner(infra, gitlabUrl, gitlab.token);
  const jms = bootstrap(infra, ['jms-core', 'python3', '/opt/jumpserver/apps/manage.py', 'shell'], jumpserverBootstrap,
    ['accessKeyId', 'accessKeySecret', 'targetAssetId', 'preAssetId', 'stagingAssetId']);
  const hub = await ensureHub(gitlabUrl, gitlab.token, config.detentPublicUrl, jumpserverUrl);
  const state: RealE2EStackState = { ...hub, mode: config.mode, remote: config.remote, bindHost: config.bindHost,
    localDetentUrl: 'http://127.0.0.1:' + config.localPort, detentPublicUrl: config.detentPublicUrl, gitlabUrl, gitlabAdminToken: gitlab.token, jumpserverUrl,
    jumpserverAccessKeyId: jms.accessKeyId, jumpserverAccessKeySecret: jms.accessKeySecret,
    targetAssetId: jms.targetAssetId, preAssetId: jms.preAssetId, stagingAssetId: jms.stagingAssetId,
    mysql, targetAssetName: target, targetAssetAddress: target, targetContainerName: targetContainer };
  await checkGitlab(state);
  await waitFor('JumpServer signed asset lookup', 30, () => checkAsset(state));

  atomicWrite(envPath, renderE2EEnv(local, state));
  atomicWrite(STACK_STATE_PATH, JSON.stringify(state, null, 2) + '\n');
  if (!local.AGENT_API_KEY?.trim()) console.warn('Missing AGENT_API_KEY in .env. Configure the model before serving Detent.');
  console.log('GitLab ' + gitlabUrl + ' · JumpServer ' + jumpserverUrl + ' · Hub ' + gitlabUrl + '/' + hub.hubProjectPath);
  console.log('Start npm run e2e:serve, then run npm run e2e.');
}

function atomicWrite(path: string, content: string) {
  const temp = path + '.' + randomUUID();
  try {
    writeFileSync(temp, content, { mode: 0o600, flag: 'wx' });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function renderE2EEnv(local: NodeJS.ProcessEnv, state: RealE2EStackState) {
  const models = ['AGENT_API_KEY', 'AGENT_BASE_URL', 'AGENT_MODEL', 'AGENT_MAX_TURNS', 'AGENT_TURN_TIMEOUT_MS',
    'JEV_PROVIDER', 'JEV_API_KEY', 'JEV_BASE_URL', 'JEV_MODEL', 'JEV_TIMEOUT_MS', 'OCR_API_KEY'];
  const vars = { ...Object.fromEntries(models.filter(k => local[k]?.trim()).map(k => [k, local[k]!])),
    HOST: '0.0.0.0', PORT: new URL(state.localDetentUrl).port || '80', TZ: 'UTC', DETENT_PUBLIC_URL: state.detentPublicUrl,
    GITLAB_BASE_URL: state.gitlabUrl, GITLAB_TOKEN: state.botToken, GITLAB_WEBHOOK_SECRET: state.webhookSecret,
    GITLAB_HUB_PROJECT_ID: String(state.hubProjectId), MYSQL_HOST: state.mysql.host, MYSQL_PORT: String(state.mysql.port),
    MYSQL_USER: state.mysql.user, MYSQL_PASSWORD: state.mysql.password, MYSQL_DATABASE: state.mysql.database,
    DETENT_SECRET_JMS_AK_ID: state.jumpserverAccessKeyId, DETENT_SECRET_JMS_AK_SECRET: state.jumpserverAccessKeySecret,
    DETENT_SECRET_CUSTOM_MCP_TOKEN: state.customMcpToken, DELIVERY_JOB_POLL_INTERVAL_MS: '1000', WATCHDOG_INTERVAL_MS: '15000' };
  return Object.entries(vars).map(([key, value]) => {
    for (const quote of ['', "'", '"', '`']) {
      if ((quote && value.includes(quote)) || (!quote && /[\r\n]/.test(value))) continue;
      const line = key + '=' + quote + value + quote;
      if (parseEnv(line)[key] === value) return line;
    }
    throw Error('Cannot encode environment variable ' + key);
  }).join('\n') + '\n';
}

async function ensureHub(url: string, admin: string, callback: string, jumpserver: string) {
  const api = gitlabApi(url, admin);
  const hubGroupPath = 'detent-e2e', hubProjectPath = hubGroupPath + '/workspace-hub';
  const group = await api.lookup<{ id: number }>('/groups/' + hubGroupPath) ??
    await api.json<{ id: number }>('/groups', 'POST', { name: hubGroupPath, path: hubGroupPath, visibility: 'private' });
  const members = await ensureMembers(api, group.id, fixedAccounts);
  const previous = existsSync(STACK_STATE_PATH) ? loadStackState() : undefined;
  const saved = previous?.gitlabUrl === url ? previous : undefined;
  let botToken = saved?.botToken;
  if (botToken) {
    const user = await api.request('/user', 'GET', undefined, botToken, [401, 403]);
    if (user.ok) {
      const identity = await user.json();
      if (identity.id !== members.bot || identity.username !== fixedAccounts.bot) botToken = undefined;
    } else {
      await user.body?.cancel();
      botToken = undefined;
    }
  }
  botToken ??= (await api.json<{ token: string }>('/users/' + members.bot + '/personal_access_tokens', 'POST', {
    name: 'detent-e2e-resident', scopes: ['api', 'read_repository', 'write_repository'],
    expires_at: new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10),
  })).token;
  const webhookSecret = saved?.webhookSecret || randomUUID(), customMcpToken = saved?.customMcpToken || randomUUID();
  const temp = envPath + '.' + randomUUID();
  try {
    await installHub({ GITLAB_BASE_URL: url, GITLAB_ADMIN_TOKEN: admin, GITLAB_TOKEN: botToken, DETENT_PUBLIC_URL: callback,
      GITLAB_WEBHOOK_SECRET: webhookSecret, DETENT_BOT_USERNAME: fixedAccounts.bot, DETENT_HUB_PROJECT: hubProjectPath }, ['--env-out', temp]);
  } finally { rmSync(temp, { force: true }); }
  const gl = projectActions(api, { dev: '', dev2: '', sre: '', reporter: '' }, fixedAccounts.sre);
  const { id } = await gl.project(hubProjectPath);
  for (const hook of await gl.hooks(id)) {
    if (hook.url !== callback + '/webhooks/gitlab' && new URL(hook.url).pathname.endsWith('/webhooks/gitlab'))
      await api.request('/projects/' + id + '/hooks/' + hook.id, 'DELETE');
  }
  const users = { version: 1, users: (['sre', 'dev', 'dev2'] as const).map(name => ({ id: fixedAccounts[name], display_name: name,
    active: true, roles: name === 'sre' ? ['prod_approver', 'mr_approver'] : [], gitlab: { username: fixedAccounts[name] } })),
    groups: { sre: ['e2e-sre'], reviewers: ['e2e-sre'] } };
  await gl.upsertFile(id, 'users.json', JSON.stringify(users), 'Configure test account roles');
  const caps = JSON.parse(await gl.getFile(id, 'capabilities.json'));
  caps.jumpserver.base_url = jumpserver;
  caps.jumpserver.environments = stackEnvironments();
  await gl.upsertFile(id, 'capabilities.json', JSON.stringify(caps), 'Connect environment inventory');
  const guide = await gl.getFile(id, 'AGENTS.md');
  const permissions = '主机仅授权 ops 普通账号，/etc/detent-demo 归 ops:ops 管理，无 sudo 权限。pre 和生产发布机共用 K3s 集群。';
  const missing = [permissions, clusterAccess].filter(line => !guide.includes(line));
  if (missing.length) await gl.upsertFile(id, 'AGENTS.md', guide + '\n' + missing.join('\n') + '\n', 'Document managed host access');
  return { hubGroupId: group.id, hubGroupPath, hubProjectId: id, hubProjectPath, botUserId: members.bot,
    botUsername: fixedAccounts.bot, botToken, webhookSecret, customMcpToken };
}

export async function verifyLiveStackAndDetent(state: RealE2EStackState) {
  const infra = infraFromState(state);
  checkServices(infra);
  await Promise.all([checkMysql(state.mysql), checkGitlab(state), checkAsset(state), checkJumpserverHealth(state.jumpserverUrl)]);
  try {
    assert.equal((await (await get(state.localDetentUrl + '/healthz')).json()).ok, true);
  } catch (cause) { throw Error('Local Detent is unavailable at ' + state.localDetentUrl + '. Start npm run e2e:serve.', { cause }); }
  await infra.probeWebhookFromGitLab(state.detentPublicUrl);
}

async function main(command: string | undefined) {
  switch (command) {
    case 'up': return up();
    case 'down': {
      const saved = existsSync(STACK_STATE_PATH) && loadStackState();
      const infra = saved && saved.mode ? infraFromState(saved) :
        createInfraRunner(await resolveInfraTarget(process.env, process.argv.slice(3)));
      infra.composeSync(['down', '-v', '--remove-orphans'], { stream: true });
      for (const path of [STACK_STATE_PATH, envPath]) rmSync(path, { force: true });
      return;
    }
    case 'status': {
      const state = loadStackState();
      infraFromState(state).composeSync(['ps', '-a'], { stream: true });
      await verifyLiveStackAndDetent(state);
      console.log('Infrastructure and bidirectional Detent connectivity are ready.');
      return;
    }
    default: throw Error('Usage: tsx scripts/e2e/stack.ts up|down|status');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv[2]).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

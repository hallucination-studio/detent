import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { cp, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, parseEnv } from 'node:util';
import { createConnection } from 'mysql2/promise';
import { liveGitLab } from './live-gitlab.js';
import { gitlabApi } from './gitlab-driver.js';
import { loadStackState, resetTargetNode } from './stack.js';
import { ensureLocalHelmPath } from './toolchain.js';
import { Driver, fixture, run } from './blackbox/driver.js';
import { startMcpServer } from './blackbox/mcp-mock-server.js';
import * as autonomy from './blackbox/suite-autonomy.js';
import * as core from './blackbox/suite-core.js';
import * as resilience from './blackbox/suite-resilience.js';
import * as security from './blackbox/suite-security.js';
import * as extensibility from './blackbox/suite-extensibility.js';
import * as lifecycle from './blackbox/suite-lifecycle.js';
import * as promotion from './blackbox/suite-promotion.js';
import type { Context, Pod } from './blackbox/types.js';

const suites = { core, resilience, security, extensibility, lifecycle, autonomy, promotion };
const root = fileURLToPath(new URL('../../', import.meta.url));
const cases = Object.entries(suites).flatMap(([suite, entries]) =>
  Object.entries(entries).map(([id, execute]) => ({ suite, id, execute })));
type TestCase = typeof cases[number];

function select() {
  const { values } = parseArgs({ options: { suite: { type: 'string' }, case: { type: 'string' }, concurrency: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log('npm run e2e:blackbox -- [--suite=core,resilience|all] [--case=C1,R1] [--concurrency=N]\nDefault suite: core. --case alone selects across all suites.');
    for (const [name, entries] of Object.entries(suites)) console.log(name + '  ' + Object.keys(entries).join(', '));
    return { selected: [], concurrency: 1 };
  }
  const groups = (values.suite ?? (values.case === undefined ? 'core' : 'all')).split(',').map(s => s.trim());
  for (const name of groups) if (name !== 'all' && !Object.hasOwn(suites, name)) throw Error('Unknown suite: ' + name);
  let selected = cases.filter(c => groups.includes('all') || groups.includes(c.suite));
  if (values.case !== undefined) {
    const ids = values.case.split(',').map(s => s.trim());
    for (const id of ids) if (!selected.some(c => c.id === id)) throw Error('Unknown case or case outside selected suites: ' + id);
    selected = selected.filter(c => ids.includes(c.id));
  }
  const fixedPort = !!(Number(process.env.E2E_POD_PORT) || process.env.E2E_DETENT_PUBLIC_URL);
  const parallelSuite = !fixedPort && selected.every(c => c.suite === 'autonomy' || c.suite === 'promotion');
  const concurrency = Number(values.concurrency ?? (parallelSuite ? 2 : 1));
  assert.ok(Number.isSafeInteger(concurrency) && concurrency > 0, '--concurrency must be a positive integer');
  if (selected.length > 1 && concurrency > 1) {
    assert.ok(!fixedPort, 'Parallel runs require a distinct webhook port per case. Unset E2E_POD_PORT and E2E_DETENT_PUBLIC_URL.');
    assert.ok(selected.filter(c => ['C3', 'R1', 'S3'].includes(c.id)).length < 2, 'Cases sharing the target configuration require --concurrency=1');
  }
  return { selected, concurrency };
}

class Audit {
  private forms = new Set<string>();
  private locations = new Set<string>();
  private sandboxRoots = new Set<string>(['/tmp/detent-sandboxes']);
  sandbox(path: string) {
    this.sandboxRoots.add(path);
    this.sandboxRoots.add(path.replace(/^\/private(?=\/tmp\/|\/var\/)/, ''));
  }
  add(...secrets: (string | undefined)[]) {
    for (const s of secrets) if (s) {
      for (const v of [s, encodeURIComponent(s), JSON.stringify(s).slice(1, -1), Buffer.from(s).toString('base64'),
        Buffer.from('oauth2:' + s).toString('base64')]) this.forms.add(v);
    }
  }
  private hideCredentials(text: string) {
    for (const s of this.forms) text = text.replaceAll(s, '[REDACTED]');
    return text.replace(/\bglpat-[\w-]{16,}|https?:\/\/oauth2:(?!\*\*\*@)[^\s/@]+@/gi, '[REDACTED]');
  }
  private hidePaths(text: string, record?: (sample: string) => void) {
    const mask = (prefix: string, offset: number, source: string) => {
      if (record) {
        const suffix = source.slice(offset + prefix.length).match(/^(?:\/[\w.-]+)*/)?.[0] ?? '';
        const path = prefix.slice(prefix.lastIndexOf('/')) + suffix;
        // Only show sandbox structure. A filename, URL query or adjacent log text can itself be a credential.
        const safeSegment = /^(?:turn-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}|sandboxes|detent-sandboxes|hub|home|workspace|projects|agents|skills|workflows|\.git|\.claude|AGENT\.md|SKILL\.md|README\.md|capabilities\.json|events\.json|users\.json)$/i;
        record(path.replace(/[^/]+/g, part => safeSegment.test(part) ? part : '…').slice(0, 120));
      }
      return '[SANDBOX]';
    };
    for (const root of this.sandboxRoots) text = text.replaceAll(root, mask);
    return text.replace(/\/(?:private\/)?(?:var|tmp)\/[^\s"'<>]*?\/turn-[a-f\d-]{36}\b/gi, mask);
  }
  redact(text: string) { return this.hidePaths(this.hideCredentials(text)); }
  scan(text: string, where: string) {
    const safe = this.hideCredentials(text);
    if (safe !== text) this.locations.add(where + ' (credential)');
    this.hidePaths(safe, sample => this.locations.add(where + ' (sandbox path) ' + sample));
  }
  verify() {
    if (this.locations.size) throw Error('Leak audit failed at ' + [...this.locations].join(', '));
  }
}

async function availablePort() {
  const server = createServer();
  const url = process.env.E2E_DETENT_PUBLIC_URL;
  server.listen(Number(process.env.E2E_POD_PORT ?? (url && new URL(url).port) ?? 0), '0.0.0.0');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
  return address.port;
}

function podHandle(env: Record<string, string>, tmp: string, audit: Audit, signal: AbortSignal, image?: string): Pod {
  let active: { process: ReturnType<typeof spawn>; closed: Promise<void>; error?: Error; id: string } | undefined;
  const tail: string[] = [];
  const handle: Pod = {
    check() {
      signal.throwIfAborted();
      if (active?.error) throw active.error;
      if (active && (active.process.exitCode !== null || active.process.signalCode)) {
        throw Error(active.id + ' exited (' + (active.process.signalCode ?? active.process.exitCode) + '). ' + tail.join('\n'));
      }
    },
    async start(id) {
      assert.ok(!active);
      const sandbox = image ? '/tmp/detent-sandboxes' : join(tmp, id, 'sandboxes');
      audit.sandbox(sandbox);
      const settings = { ...env, POD_ID: id, EPHEMERAL_ROOT: sandbox };
      if (!image) {
        await mkdir(join(tmp, id), { recursive: true });
        Object.assign(settings, { HOME: join(tmp, id), TMPDIR: join(tmp, id) });
      }
      const container = image && image.split(':')[1];
      const args = image ? ['run', '--rm', '--init', '--name', container!, '--network', 'host',
        ...Object.keys(settings).flatMap(key => ['-e', key]), image] : ['packages/delivery/dist/server.js'];
      const child = spawn(image ? 'docker' : process.execPath, args, {
        cwd: root, env: image ? { ...process.env, ...settings } : settings, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
      const instance = { process: child, closed: new Promise<void>(resolve => child.once('close', () => resolve())), id, error: undefined as Error | undefined };
      active = instance;
      child.on('error', e => { instance.error = e; });
      tail.length = 0;
      for (const [stream, name] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']] as const) {
        createInterface({ input: stream }).on('line', line => {
          audit.scan(line, id + ' ' + name);
          tail.push(audit.redact(line).slice(-500));
          if (tail.length > 5) tail.shift();
        });
      }
      const deadline = Date.now() + 60000;
      let last = '';
      while (Date.now() < deadline) {
        handle.check();
        let response: Response | undefined;
        try { response = await fetch('http://127.0.0.1:' + env.PORT + '/healthz', { signal: AbortSignal.timeout(1800) }); }
        catch (e) { last = String(e); }
        if (response) {
          last = 'HTTP ' + response.status;
          if (response.status === 200) {
            const health = await response.json();
            assert.deepEqual({ ok: health.ok, podId: health.podId }, { ok: true, podId: id });
            return;
          }
        }
        await delay(400);
      }
      throw Error('No healthy ' + id + ' (' + last + '). ' + tail.join('\n'));
    },
    async stop(crash = false) {
      if (!active) { assert.ok(!crash, 'No running Pod to crash'); return false; }
      if (crash) handle.check();
      const { process: child, closed } = active;
      const kill = (sig: NodeJS.Signals) => {
        if (!child.pid) return;
        try { process.kill(-child.pid, sig); }
        catch (err) { if ((err as NodeJS.ErrnoException).code !== 'ESRCH') throw err; }
      };
      if (image && child.exitCode === null && !child.signalCode && !active.error) {
        await run('docker', ['stop', '--time', '10', image.split(':')[1]], { timeout: 20000 });
      } else kill(crash ? 'SIGKILL' : 'SIGTERM');
      const force = setTimeout(() => kill('SIGKILL'), 12000);
      try {
        await closed;
        if (crash) assert.equal(child.signalCode, 'SIGKILL', 'Pod did not die from the injected SIGKILL');
        return child.exitCode === 0;
      } finally { clearTimeout(force); active = undefined; }
    },
  };
  return handle;
}

async function seed(gl: ReturnType<typeof liveGitLab>, id: number, name: string) {
  const dir = fixture(name);
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  await gl.seedFiles(id, await Promise.all(entries.filter(e => e.isFile()).map(async e => {
    const path = join(e.parentPath, e.name);
    return { file_path: relative(dir, path), content: await readFile(path, 'utf8') };
  })));
}

async function runCase(test: TestCase, signal: AbortSignal, parallel: boolean) {
  const promote = test.suite === 'promotion';
  if (promote) await run('ocr', ['--version'], { timeout: 10000, signal });
  const stack = loadStackState();
  const file = parseEnv(await readFile(join(root, '.env'), 'utf8'));
  const models = Object.fromEntries(Object.entries(file).filter(([k, v]) => /^(AGENT_|JEV_|OCR_API_KEY$)/.test(k) && v));
  if (promote) {
    models.AGENT_API_KEY = process.env.AGENT_API_KEY || models.AGENT_API_KEY;
    models.OCR_API_KEY = process.env.OCR_API_KEY || models.OCR_API_KEY || models.AGENT_API_KEY;
  }
  assert.ok(models.AGENT_API_KEY, 'Missing AGENT_API_KEY in .env');
  if (['S3', 'AUTO3', 'AUTO4'].includes(test.id)) assert.ok(['bailian', 'typesafe', 'custom'].includes(models.JEV_PROVIDER ?? ''), test.id + ' requires a real Jev provider');
  const timeout = Number(process.env.E2E_PHASE_TIMEOUT_MS ?? 240000);
  assert.ok(Number.isSafeInteger(timeout) && timeout > 0);
  const gl = liveGitLab(stack.gitlabUrl, stack.gitlabAdminToken);
  const hookSecret = randomBytes(32).toString('hex');
  const audit = new Audit();
  const token = test.id === 'E1' ? file.DETENT_SECRET_CUSTOM_MCP_TOKEN || randomBytes(32).toString('hex') : undefined;
  audit.add(models.AGENT_API_KEY, models.OCR_API_KEY, token, hookSecret, stack.gitlabAdminToken, stack.mysql.password, stack.jumpserverAccessKeyId, stack.jumpserverAccessKeySecret,
    ...Object.entries(file).filter(([k]) => /^DETENT_SECRET_|(?:_KEY|_TOKEN|_PASSWORD|_SECRET|_ACCESS_KEY_ID)$/.test(k)).map(([, v]) => v));
  const tmp = await mkdtemp(join(tmpdir(), 'detent-blackbox-'));
  const errors: string[] = [];
  const cleanup: Context['cleanup'] = [];
  let pod: Pod | undefined;
  let driver: Driver | undefined;
  const errorText = (e: unknown): string => e instanceof AggregateError ? [e.message, ...e.errors.map(errorText)].join('\n') :
    e instanceof Error ? e.message : String(e);
  async function finish(name: string, fn: () => Promise<unknown>) {
    try { await fn(); } catch (e) { errors.push(name + ': ' + errorText(e)); }
  }
  try {
    console.log(test.id + '  ' + gl.groupPath);
    // A parked promotion intentionally remains recoverable after its Pod stops.
    // Isolate it from the next case's Watchdog even when cases run sequentially.
    if (parallel || promote) {
      const db = await createConnection(stack.mysql);
      cleanup.push(() => db.end());
      const name = 'detent-e2e-' + randomBytes(16).toString('hex');
      await db.query('CREATE DATABASE ??', [name]);
      cleanup.push(() => db.query('DROP DATABASE ??', [name]));
      stack.mysql.database = name;
    }
    const { botId, botToken } = await gl.ensureUsers(test.id === 'AUTO4' ? 30 : 40);
    audit.add(...gl.credentials);
    const port = await availablePort();
    const publicUrl = gl.detentPublicUrl(port);
    const image = test.id === 'L1' ? 'detent-blackbox:' + gl.groupPath : undefined;
    const bootstrapEnv: Record<string, string> = {
      GITLAB_BASE_URL: stack.gitlabUrl, GITLAB_ADMIN_TOKEN: stack.gitlabAdminToken, GITLAB_TOKEN: botToken, GITLAB_WEBHOOK_SECRET: hookSecret,
      DETENT_PUBLIC_URL: publicUrl, DETENT_HUB_PROJECT: gl.hubProjectPath,
      DETENT_TARGET_PROJECTS: promote ? '' : Object.values(gl.targetProjects).join(','),
    };
    const envFile = join(tmp, '.env');
    const common = { cwd: root, timeout: 240000, signal };
    if (image) {
      await run('docker', ['build', '-t', image, '-f', 'Dockerfile', '.'], { ...common, timeout: 900000, maxBuffer: 16 * 1024 * 1024 });
      cleanup.push(() => run('docker', ['image', 'rm', image], { timeout: 45000 }));
    }
    const bootstrap = async (initial = false) => {
      if (image) {
        // Seed a previous template edition on the initial installation. The upgrade
        // uses the current official files baked into the very same Docker image.
        const selector: string[] = [];
        if (initial) {
          const templates = join(tmp, 'installed-templates');
          await cp(join(root, 'examples/hub-workspace'), templates, { recursive: true });
          const agent = join(templates, 'AGENTS.md'), skill = join(templates, 'skills/env-topology/SKILL.md');
          const [currentAgent, currentSkill] = await Promise.all([agent, skill].map(path => readFile(path, 'utf8')));
          const previousAgent = currentAgent.split('\n').filter(line => !line.includes('detent_watch')).join('\n');
          const previousSkill = currentSkill.split('\n## 默认环境矩阵')[0];
          assert.notEqual(previousAgent, currentAgent, 'Missing AGENTS.md edition delta');
          assert.notEqual(previousSkill, currentSkill, 'Missing Skill edition delta');
          await Promise.all([writeFile(agent, previousAgent), writeFile(skill, previousSkill)]);
          selector.push('-e', 'DETENT_HUB_TEMPLATE_DIR=/state/installed-templates');
        }
        // Host networking preserves GitLab's advertised loopback clone URL as well as the published database port.
        const output = await run('docker', ['run', '--rm', '--network', 'host', '--user', String(process.getuid!()) + ':' + process.getgid!(),
          '-v', tmp + ':/state', ...selector, ...Object.keys(bootstrapEnv).flatMap(k => ['-e', k]), image, 'node',
          '/app/scripts/bootstrap.ts', '--welcome-issue', '--env-out', '/state/.env'], {
          ...common, env: { ...process.env, ...bootstrapEnv },
        });
        audit.scan(output.stdout + '\n' + output.stderr, 'container bootstrap');
      } else {
        const output = await run(process.execPath, ['--import', 'tsx', 'scripts/bootstrap.ts', '--env-out', envFile],
          { ...common, env: { PATH: process.env.PATH, HOME: tmp, ...bootstrapEnv } });
        audit.scan(output.stdout + '\n' + output.stderr, 'bootstrap');
      }
    };
    await bootstrap(true);
    const config = parseEnv(await readFile(envFile, 'utf8'));
    const paths = gl.targetProjects;
    const [hubProject, ...targets] = await Promise.all([gl.hubProjectPath,
      ...(promote ? [] : [paths.web, paths.api, paths.ansible, paths.helm])].map(gl.project));
    // Promotion cases create their own service. Keep unused Driver slots outside the GitLab project ID range.
    const unused = { id: 0, path_with_namespace: '' };
    const [web = unused, api = unused, ansible = unused, helm = unused] = targets;
    const hub = hubProject.id;
    assert.equal(Number(config.GITLAB_HUB_PROJECT_ID), hub);
    if (promote) await gl.syncProjectMembers(hub, botId);
    const users = { version: 1, users: ['sre', 'dev', 'dev2'].map(name => ({
      id: 'e2e-' + name, display_name: name, active: true, roles: name === 'sre' ? ['prod_approver', 'mr_approver'] : [],
      gitlab: { username: 'e2e-' + name },
    })), groups: { sre: ['e2e-sre'], reviewers: ['e2e-sre'] } };
    await gl.upsertFile(hub, 'users.json', JSON.stringify(users), 'Configure platform approval owners');
    if (!promote) await gl.upsertFile(api.id, 'service.conf', 'port=19092\n', 'Import service configuration');
    if (['C3', 'R1'].includes(test.id)) await seed(gl, ansible.id, 'ansible-infra');
    if (['C4', 'R2', 'S1'].includes(test.id)) await seed(gl, helm.id, 'helm-charts');
    if (!image) {
      const caps = JSON.parse(await gl.getFile(hub, 'capabilities.json'));
      caps.jumpserver.base_url = stack.jumpserverUrl;
      if (['AUTO3', 'AUTO4'].includes(test.id)) {
        caps.jumpserver.default_account = 'ops';
        caps.jumpserver.environments = {
          pre: { match: ['label:env:pre'], approver_tier: 'standard', owner: 'user:e2e-sre' },
          prod: { match: ['label:env:prod'], approver_tier: 'prod', owner: 'user:e2e-sre' },
        };
      }
      await gl.upsertFile(hub, 'capabilities.json', JSON.stringify(caps), 'Connect environment inventory');
      await gl.upsertFile(hub, 'AGENTS.md', (await gl.getFile(hub, 'AGENTS.md')) +
        '\n主机仅授权 ops 普通账号，/etc/detent-demo 归 ops:ops 管理，无 sudo 权限。pre 和生产发布机共用 K3s 集群。\n', 'Document host permissions and shared cluster');
    }
    if (['C3', 'R1', 'S3'].includes(test.id)) {
      resetTargetNode();
      cleanup.push(async () => resetTargetNode());
    }
    const mcp = token ? await startMcpServer(token) : undefined;
    if (mcp) cleanup.push(mcp.close);
    const jevTimeoutMs = 400;
    let jevUrl: string | undefined;
    let jevClientTimedOut = false;
    if (test.id === 'AUTO5') {
      // Accept decision requests but never respond within the configured client deadline.
      const stalled = createHttpServer((req, res) => {
        let serverTimedOut = false;
        res.once('close', () => {
          if (req.method === 'POST' && req.url === '/v1/systemone' && !serverTimedOut) jevClientTimedOut = true;
        });
        req.resume();
        res.setTimeout(5000, () => { serverTimedOut = true; res.destroy(); });
      });
      stalled.listen(0, '127.0.0.1');
      await once(stalled, 'listening');
      cleanup.push(() => new Promise<void>((resolve, reject) => stalled.close(e => e ? reject(e) : resolve())));
      const address = stalled.address();
      assert.ok(address && typeof address === 'object');
      jevUrl = 'http://127.0.0.1:' + address.port;
    }
    const env: Record<string, string> = {
      ...config, ...models, HOST: '0.0.0.0', PORT: String(port), TZ: 'UTC',
      MYSQL_HOST: stack.mysql.host, MYSQL_PORT: String(stack.mysql.port), MYSQL_USER: stack.mysql.user,
      MYSQL_PASSWORD: stack.mysql.password, MYSQL_DATABASE: stack.mysql.database, DELIVERY_JOB_POLL_INTERVAL_MS: '1000',
      ...(!image && { PATH: ['C4', 'R2', 'S1'].includes(test.id) ? await ensureLocalHelmPath() : process.env.PATH ?? '',
        DETENT_SECRET_JMS_AK_ID: stack.jumpserverAccessKeyId,
        DETENT_SECRET_JMS_AK_SECRET: stack.jumpserverAccessKeySecret }),
      ...(token && { DETENT_SECRET_CUSTOM_MCP_TOKEN: token }),
      ...(jevUrl && { JEV_PROVIDER: 'custom', JEV_MODEL: 'unavailable', JEV_API_KEY: '',
        JEV_BASE_URL: jevUrl, JEV_TIMEOUT_MS: String(jevTimeoutMs), DETENT_AUTO_WRITE_LIMIT: '2' }),
      ...(test.id === 'R3' && { LEASE_TTL_SECONDS: '15', WATCHDOG_INTERVAL_MS: '15000' }),
      ...(test.id === 'R4' && { WATCHDOG_INTERVAL_MS: '15000' }),
    };
    pod = podHandle(env, tmp, audit, signal, image);
    try { await pod.start(test.id === 'R3' ? 'pod-a' : 'pod-' + hub); }
    catch (e) {
      throw Error('Pod startup failed (WATCHDOG_INTERVAL_MS=' + env.WATCHDOG_INTERVAL_MS + '): ' + errorText(e), { cause: e });
    }
    driver = new Driver({ gl, hub, database: stack.mysql.database, web, api, ansible, helm, botId, tmp, hookSecret, hookUrl: publicUrl + '/webhooks/gitlab',
      target: stack.targetContainerName, pod, timeout, cleanup, addSecrets: (...values) => audit.add(...values), mcp, upgrade: image ? bootstrap : undefined });
    if (test.suite === 'autonomy') {
      // GitLab publishes new private projects before inherited access is visible to the members' PATs.
      const actors = test.id === 'AUTO4' ? ['dev', 'sre', 'reporter'] as const : ['dev', 'sre'] as const;
      await Promise.all([hub, api.id, web.id, ansible.id].flatMap(id => actors.map(actor =>
        driver!.wait('project ' + id + ' visible to e2e-' + actor, () => gl.projectVisibleTo(id, actor), 60000))));
    }
    const hook = await driver.hook(hub);
    assert.ok(hook.issues_events && hook.note_events && hook.emoji_events, 'Hub webhook lacks required events');
    await test.execute(driver);
    if (jevUrl) assert.ok(jevClientTimedOut, 'No Jev client timed out before the server closed its connection');
    pod.check();
  } catch (e) {
    errors.push(errorText(e));
    await finish('Read Hub Issue for failure diagnosis', async () => {
      const context = await driver?.issueDiagnostic(text => audit.redact(text));
      if (context) errors.push(context);
    });
  } finally {
    await finish('Stop delivery', async () => pod?.stop());
    audit.add(...gl.credentials);
    await finish('GitLab discovery and audit', async () => {
      for (const p of await gl.listProjects()) await finish('Audit project ' + p.id, async () => {
        for (const i of await gl.listIssues(p.id)) audit.scan(i.title + '\n' + (i.description ?? ''), p.id + '#' + i.iid);
        for (const { iid } of await gl.listMrs(p.id)) {
          const m = await gl.getMr(p.id, iid);
          const ref = p.id + '!' + iid;
          audit.scan(m.title + '\n' + (m.description ?? ''), ref);
          for (const diff of await gl.mrDiffs(p.id, iid)) audit.scan([diff.old_path, diff.new_path, diff.diff].join('\n'), ref + ' diff');
        }
        await gl.auditNotes(p.id, (body, location) => audit.scan(body, location));
      });
    });
    await finish('Leak audit', async () => audit.verify());
    for (const action of cleanup.reverse()) await finish('Fixture cleanup', action);
    await finish('GitLab group and credential cleanup', gl.close);
    await finish('Temporary directory cleanup', () => rm(tmp, { recursive: true, force: true }));
  }
  if (errors.length) throw Error(audit.redact(errors.join('\n')));
}

async function main() {
  const { selected, concurrency } = select();
  if (!selected.length) return;
  if (selected.some(test => test.suite === 'promotion')) {
    const { gitlabUrl, gitlabAdminToken } = loadStackState();
    const runners = await gitlabApi(gitlabUrl, gitlabAdminToken).all<{ paused: boolean }>('/runners/all?type=instance_type&status=online');
    assert.ok(runners.some(r => !r.paused), 'Promotion requires an online, unpaused GitLab instance runner');
  }
  const stop = new AbortController();
  const interrupt = () => stop.abort(Error('Interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const failures: string[] = [];
  try {
    const queue = selected.values();
    const worker = async () => {
      for (const test of queue) {
        if (stop.signal.aborted) return;
        try { await runCase(test, stop.signal, concurrency > 1 && selected.length > 1); console.log('PASS ' + test.id); }
        catch (e) {
          failures.push(test.id);
          console.error('FAIL ' + test.id + '\n' + (e instanceof Error ? e.message : String(e)));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, worker));
    stop.signal.throwIfAborted();
  } finally { process.off('SIGINT', interrupt); process.off('SIGTERM', interrupt); }
  if (failures.length) throw Error('Failed cases: ' + failures.join(', '));
}
main().catch(e => { console.error(e.message); process.exitCode = 1; });

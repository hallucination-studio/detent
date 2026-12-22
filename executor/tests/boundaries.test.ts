import { readModule, renderModule } from './adapter-fixture.ts';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { AdapterObserver, resolveConnection, createModelProxy, createObserve,
  EphemeralSecretStore, loadHubRepository, openLab, SshExchangeCarrier } from '../index.ts';
import { jsonBody } from '../server.ts';
import { buildLinuxContainerArgs } from '../../runtime/src/index.js';
import { syncHubProjectSnapshots } from '../lab/workspace.ts';
import * as gitConnector from '../connectors/git.ts';
import { listen } from '../server.ts';
import { bash, identity, observe, outputs, upstream, using, testDriver } from './fixture.ts';
import { scratch } from './delivery-fixture.ts';
import { repository } from './hub-fixture.ts';
import { git } from '../connectors/git.ts';

const configLines = '/etc/order-api/runtime.conf\n/workspace/config.yaml\n192.168.242.116';

it('preserves private file and log content across exchange and MCP, with credentials removed', async () => {
  const secret = crypto.randomUUID();
  const raw = configLines + '\n' + secret + '\nglpat-hidden\n-----BEGIN PRIVATE KEY-----\nkey-body\n-----END PRIVATE KEY-----';
  const expected = configLines + '\n[redacted]\n[redacted]\n[redacted]';
  const path = '/projects/{resource.projectId}/repository/files/{input.path}/raw';
  let status = 200;
  const connection = resolveConnection({ carrier: 'http', binding: 'gitlab', level: 'internal', origin: 'https://git.example/api/v4',
    read: { kind: 'header', headerName: 'PRIVATE-TOKEN', valueEnv: 'READ' },
    operations: [{ id: 'file', method: 'GET', effect: 'read', resourceType: 'project', pathTemplate: path }] },
  { READ: secret }, { fetch: async () => new Response(raw, { status }) });
  const connections = new Map([['gitlab', connection]]);
  const observer = new AdapterObserver({ connections, secrets: new EphemeralSecretStore() });
  const slots = { projectId: 7 }, input = { path: 'example.conf' };
  const base = { version: 1, carrier: 'http', id: 'gitlab.file', resourceType: 'project', binding: 'gitlab',
    effect: 'read', input: { path: 'repo-path' } };
  const step = { id: 'result', operation: 'file', path, responseMode: 'text' };
  const manifest = readModule(base, step);
  const read = (spec = manifest) => observer.read(spec, slots, input, 'internal');
  expect(await read()).toMatchObject({ status: 'ok', data: expected });
  expect(await read(readModule(base, { ...step, responseMode: 'tail' })))
    .toMatchObject({ status: 'ok', data: expected });
  const gateway = using(await createObserve({ connections, adapters: [
    { key: 'sample', adapterId: manifest.meta.id, adapter: manifest, resourceSlots: slots, level: 'internal' },
  ] }, async () => true));
  const { token } = gateway.issue({ ...identity, sessionId: 'private', expiresAt: Date.now() + 60000 });
  const result = await (await fetch(gateway.url + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token,
    accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'observe_resource', arguments: { adapterId: manifest.meta.id, input } } }) })).json();
  expect(JSON.parse(result.result.content[0].text)).toMatchObject({ status: 'ok', data: expected });
  expect(gateway.capabilities('internal')).not.toHaveProperty('watch');
  status = 404;
  const missing = { status: 'unavailable', summary: '目标资源不存在或仓库为空（HTTP 404）' };
  expect(await read()).toMatchObject(missing);
  expect(await read(renderModule(base, { ...step, method: 'GET' }))).toMatchObject(missing);
  expect(await read(readModule(base, { ...step, optional: true }))).toMatchObject({ status: 'ok', data: null });
  for (status of [401, 403]) expect((await read()).status).toBe('unauthorized');
  for (status of [400, 422]) expect((await read()).summary).toContain('HTTP_' + status);
  for (status of [409, 500]) expect((await read()).summary).toBe('未能读取来源');
});

it('keeps target paths and addresses while removing one-use SSH credentials', async () => {
  const secrets = new EphemeralSecretStore();
  const values = { username: 'JMS-' + crypto.randomUUID(), password: crypto.randomUUID(), token: crypto.randomUUID() };
  const handle = secrets.issue({ issuerBinding: 'api', consumerBinding: 'shell', targetId: 'node',
    purpose: 'ssh-auth', operationId: 'inspect', ttlSeconds: 30 }, values);
  const connection = resolveConnection({ carrier: 'ssh', binding: 'shell', host: 'example.org', issuerBindings: ['api'],
    operations: [{ id: 'inspect', resourceType: 'host', effect: 'read', allowedCommands: ['inspect'] }] }, {},
  { sshRunner: async ({ username, password }) => ({ exitCode: 0, output: [configLines, username, password, values.token].join('\n') }) });
  const ssh = new SshExchangeCarrier(connection, secrets);
  const result = await ssh.execute({ handle, targetId: 'node', operationId: 'inspect', effect: 'read',
    resourceType: 'host', command: 'inspect', timeoutMs: 1000 });
  expect(result.output).toBe(configLines + '\n[redacted]\n[redacted]\n[redacted]');
});

function snapshotFixture(origin: string) {
  const hub = repository(), app = repository(), bare = join(scratch(), 'app.git');
  const revision = app.commit({ 'config/runtime.conf': 'pinned-content\n' });
  app.git('clone', '--bare', '--no-local', app.repo, bare);
  const project = (id: string, repositories: Record<string, number | string>) => JSON.stringify({
    id, owners: { project: [1] }, repositories: Object.fromEntries(Object.entries(repositories)
      .map(([role, projectId]) => [role, { projectId }])) });
  const sha = hub.commit({
    'projects/one.json': project('one', { app: 11, infra: 'team/chart', hidden: 13, empty: 14, missing: 15, bad: 16 }),
    'projects/two.json': project('two', { app: 21 }),
  });
  const token = crypto.randomUUID();
  const connection = resolveConnection({ carrier: 'http', binding: 'gitlab', level: 'internal', origin,
    read: { kind: 'header', headerName: 'PRIVATE-TOKEN', valueEnv: 'READ' },
    operations: [{ id: 'project', method: 'GET', effect: 'read', resourceType: 'project',
      pathTemplate: '/projects/{resource.projectId}' }] }, { READ: token });
  const resolveRepoRemote = vi.fn(async (repo: { projectId: number | string; defaultBranch: string }) => {
    const key = String(repo.projectId);
    if (key === '15' || key === '14' || key === '16') return undefined;
    const id = key === 'team/chart' ? 12 : Number(key);
    const level = id === 13 ? 'confidential' as const : 'internal' as const;
    return {
      remoteUrl: `${origin.replace(/\/+$/, '').replace(/\/api\/v\d+$/, '')}/team/repo-${id}.git`,
      defaultBranch: repo.defaultBranch || 'main',
      level,
      mirrorKey: `repo-${id}.git`,
    };
  });
  const realSync = gitConnector.syncRepoMirror;
  // Substitute only the remote transport. Keep the actual bare mirror, Git fetch and detached checkout.
  const sync = vi.spyOn(gitConnector, 'syncRepoMirror').mockImplementation((repo, options) => {
    if (!options?.remoteUrl) return realSync(repo, options);
    return realSync(repo, { ...options, remoteUrl: pathToFileURL(bare).href });
  });
  return { hub, sha, revision, connection, resolveRepoRemote, token, sync };
}

it('mounts only the caller project snapshots and reads the worker bundle from a stock DSH shell', async () => {
  const { hub, revision, connection, resolveRepoRemote, token, sync } = snapshotFixture('http://127.0.0.1:18080/api/v4/');
  const memoryDir = scratch();
  const probe = [
    'const fs = require("node:fs");',
    'const file = "../repos/app/config/runtime.conf";',
    'console.log(fs.readFileSync(file, "utf8").trim());',
    'for (const path of [file, "../repos/infra/new"]) {',
    '  try { fs.writeFileSync(path, "unexpected"); } catch (e) { console.log(e.code); }',
    '}',
  ].join(' ');
  const model = await upstream(req => outputs(req).length ? 'done' : bash("node -e '" + probe + "'"));
  const lab = using(await openLab({ ...model.config, memoryDir, callerProjects: ['99'],
    resolveRepoRemote,
    watchTools: { registerWatch: vi.fn() },
    sources: { git: { repo: hub.repo, level: 'internal' }, connections: new Map([['gitlab', connection]]) },
    testDriver: { platform: testDriver.platform, prepareLaunch(spec) {
      const reposDir = join(spec.workspace, '..', 'repos');
      expect(spec.readonlyPaths).toEqual(expect.arrayContaining([reposDir, join(reposDir, 'app'), join(reposDir, 'infra')]));
      expect(buildLinuxContainerArgs(spec)).toContainEqual(expect.stringContaining('dst=' + reposDir + ',bind-recursive=disabled,readonly'));
      expect(JSON.parse(readFileSync(spec.instructions, 'utf8'))).toMatchObject({ capabilities: { watch: true } });
      expect(existsSync(join(reposDir, 'app/.git/hooks'))).toBe(false);
      return testDriver.prepareLaunch(spec);
    } },
  }, { ...identity, audience: 'internal', projectId: '11', internal: false }, async () => true));
  expect(lab.repoSnapshots).toEqual([
    { alias: 'app', project: 'one', role: 'app', projectId: 11, defaultBranch: 'main', revision, path: '../repos/app' },
    { alias: 'infra', project: 'one', role: 'infra', projectId: 'team/chart', defaultBranch: 'main', revision, path: '../repos/infra' },
  ]);
  expect(resolveRepoRemote).toHaveBeenCalledTimes(6);
  expect(sync).toHaveBeenCalledWith(join(memoryDir, '.repo-mirrors/repo-11.git'), expect.objectContaining({
    remoteUrl: 'http://127.0.0.1:18080/team/repo-11.git', ref: 'main', readToken: token, timeoutMs: 60000 }));
  expect(sync.mock.calls.find(([p]) => p === join(memoryDir, '.repo-mirrors/repo-11.git'))?.[1]?.authHeader).toBeUndefined();
  expect(sync.mock.calls.filter(([, options]) => options?.remoteUrl)).toHaveLength(2);
  const dir = join(lab.workspace, '../repos/app');
  expect(git(dir, ['rev-parse', 'HEAD']).trim()).toBe(revision);
  expect(git(dir, ['remote', 'get-url', 'origin']).trim()).toBe('DISABLED');
  expect(existsSync(join(dir, '.git/hooks'))).toBe(false);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  expect(statSync(join(dir, 'config/runtime.conf')).mode & 0o777).toBe(0o644);
  expect(existsSync(join(dir, '../hidden'))).toBe(false);
  await lab.run('inspect snapshots');
  expect(JSON.parse(readFileSync(join(lab.workspace, '../context.json'), 'utf8')).repoSnapshots).toEqual(lab.repoSnapshots);
  expect(model.failures).toEqual([]);
  const [shell] = outputs(model.requests.at(-1)!);
  expect(shell).toContain('pinned-content');
  const prompt = JSON.stringify(model.requests[0]);
  expect(prompt).toContain('本地已只读挂载关联仓快照');
  expect(prompt).toContain('优先用 register_watch');
  expect(prompt).not.toContain(token);
  expect(lab.clean(configLines)).toContain('[private]');
  expect(lab.clean(configLines)).toContain('[workspace]');
});

it('scopes aliases across hub projects, supports non-GitLab slugs without resolver, and avoids fetching for unrelated callers', async () => {
  const { hub, sha, connection, resolveRepoRemote } = snapshotFixture('https://git.example/subpath');
  const { hubProjects } = loadHubRepository(hub.repo, sha);
  const caller = { ...identity, audience: 'internal' as const, projectId: 99 };
  expect(await syncHubProjectSnapshots({}, caller, scratch(), hubProjects, connection)).toEqual([]);
  expect(resolveRepoRemote).not.toHaveBeenCalled();
  const selected = await syncHubProjectSnapshots({ callerProjects: ['99'], resolveRepoRemote }, caller, scratch(), hubProjects, connection);
  expect(selected.map(repo => repo.path)).toEqual(['../repos/one--app', '../repos/one--infra', '../repos/two--app']);

  // Direct slug-based Git remote works without any GitLab REST API resolver (GitHub / Gitea / self-hosted Git).
  const giteaHub = repository();
  const giteaSha = giteaHub.commit({
    'projects/svc.json': JSON.stringify({ id: 'svc', owners: { project: [1] }, repositories: { app: { projectId: 'acme/order-api' } } }),
  });
  const giteaConn = resolveConnection({
    carrier: 'http', binding: 'gitea', level: 'internal', origin: 'https://gitea.example/api/v1',
    read: { kind: 'bearer', tokenEnv: 'READ' },
    operations: [{ id: 'repo', method: 'GET', effect: 'read', resourceType: 'repository', pathTemplate: '/repos/{resource.projectId}' }],
  }, { READ: 'tok-gitea' });
  const slugSnaps = await syncHubProjectSnapshots(
    { callerProjects: ['acme/order-api'] },
    { ...identity, audience: 'internal', projectId: 'acme/order-api' },
    scratch(),
    loadHubRepository(giteaHub.repo, giteaSha).hubProjects,
    giteaConn,
  );
  expect(slugSnaps.map(s => s.alias)).toEqual(['app']);
});

it('blocks confidential cross-repo snapshots when caller-supplied canAccessRepo denies access or is absent', async () => {
  const { hub, sha, connection, resolveRepoRemote } = snapshotFixture('https://git.example/api/v4');
  const { hubProjects } = loadHubRepository(hub.repo, sha);
  const caller = { channel: 'gitlab', permissionDomain: 'ops', projectId: 11, speakerId: '7',
    audience: 'confidential' as const, internal: false };
  const canAccessRepo = vi.fn(async (repoSpec: { projectId: number | string }) => String(repoSpec.projectId) === '11');
  const selected = await syncHubProjectSnapshots({ resolveRepoRemote, canAccessRepo }, caller, scratch(), hubProjects, connection);
  expect(selected.map(r => r.projectId)).toEqual([11]);
  expect(canAccessRepo).toHaveBeenCalled();

  // Without canAccessRepo, cross-project confidential snapshots fail closed.
  const noCheckHub = repository();
  const noCheckSha = noCheckHub.commit({
    'projects/a.json': JSON.stringify({ id: 'a', owners: { project: [1] }, repositories: { app: { projectId: 'org/a' }, other: { projectId: 'org/b' } } }),
  });
  const confConn = resolveConnection({
    carrier: 'http', binding: 'git', level: 'confidential', origin: 'https://git.example',
    read: { kind: 'bearer', tokenEnv: 'READ' },
    operations: [{ id: 'repo', method: 'GET', effect: 'read', resourceType: 'repository', pathTemplate: '/repos/{resource.projectId}' }],
  }, { READ: 'tok-conf' });
  const closed = await syncHubProjectSnapshots(
    {},
    { ...caller, projectId: 'org/a' },
    scratch(),
    loadHubRepository(noCheckHub.repo, noCheckSha).hubProjects,
    confConn,
  );
  expect(closed.map(r => r.projectId)).toEqual(['org/a']);

  // Clone failures must be logged and surfaced via onSnapshotError rather than swallowed silently.
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const failures: Array<{ alias: string; error: string }> = [];
  const failingHub = repository();
  const failingSha = failingHub.commit({
    'projects/fail.json': JSON.stringify({ id: 'fail', owners: { project: [1] }, repositories: { app: { projectId: 'org/fail' } } }),
  });
  const failingResolver = vi.fn(async () => { throw Error('clone timed out with tok-secret'); });
  try {
    const snaps = await syncHubProjectSnapshots(
      { callerProjects: ['org/fail'], resolveRepoRemote: failingResolver, sources: { git: { repo: failingHub.repo, level: 'internal', readToken: 'tok-secret' } } },
      { ...caller, projectId: 'org/fail', audience: 'internal' },
      scratch(),
      loadHubRepository(failingHub.repo, failingSha).hubProjects,
      undefined,
      f => failures.push({ alias: f.alias, error: f.error }),
    );
    expect(snaps).toEqual([]);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ alias: 'app', error: 'clone timed out with [redacted]' });
    expect(warnSpy).toHaveBeenCalledWith('REPO_SNAPSHOT_FAILED', expect.stringContaining('[redacted]'));
  } finally {
    warnSpy.mockRestore();
  }
});

it('reserves output before dispatch, pins route and auth, tracks usage and refuses leaked errors', async () => {
  const mock = await upstream(() => 'ok');
  const proxy = using(await createModelProxy(mock.config));
  const limits = { sessionId: 'a', maxRequests: 2, maxTotalOutputTokens: 32, ttlMs: 60000,
    maxOutputTokensPerRequest: 20, allowedModels: ['a'] };
  const token = proxy.issue(limits);
  const send = (key: string, body = {}, path = '/v1/messages', base = proxy.url) => fetch(base + path, {
    method: 'POST', headers: { 'x-api-key': key, authorization: 'not-forwarded' },
    body: JSON.stringify({ model: 'a', messages: [], max_tokens: 20, stream: true, ...body }),
  });
  expect((await fetch(proxy.url + '/v1/messages')).status).toBe(404);
  for (const path of ['/models', '/v1/messages?url=x', '/v1/messages/']) expect((await send(token.token, {}, path)).status).toBe(404);
  expect((await send('invalid')).status).toBe(401);
  expect((await send(token.token, { model: 'b' })).status).toBe(403);
  expect((await send(token.token, { max_tokens: 21 })).status).toBe(429);
  expect(await (await send(token.token)).text()).toContain('message_stop');
  expect(token.usage()).toEqual({ requests: 1, outputTokens: 12, inputTokens: 100 });
  await (await send(token.token)).text();
  expect((await send(token.token, { max_tokens: 1 })).status).toBe(429);
  token.revoke();
  expect((await send(token.token)).status).toBe(401);
  const expired = proxy.issue({ ...limits, ttlMs: 1 });
  await new Promise(resolve => setTimeout(resolve, 5));
  expect((await send(expired.token)).status).toBe(401);
  const small = proxy.issue({ ...limits, maxTotalOutputTokens: 20 });
  await (await send(small.token)).text();
  expect((await send(small.token)).status).toBe(429);
  const redirect = using(await listen(async (_, res) => { res.writeHead(302, { Location: mock.config.baseUrl! }).end('private-value'); }));
  const other = using(await createModelProxy({ apiKey: 'private-value', baseUrl: redirect.url }));
  const failure = await send(other.issue(limits).token, {}, '/v1/messages', other.url);
  expect(failure.status).toBe(502);
  expect(await failure.text()).not.toContain('private-value');
  expect(mock.requests).toHaveLength(3);
});

it('rechecks MCP resources, revoked rights, session rate and visibility even after discovery', async () => {
  let active = true;
  const gateway = using(await createObserve({ limits: { maxRequestsPerMinute: 3 },
    http: [{ name: 'hidden', paths: ['/x'], baseUrl: 'https://example.org', level: 'restricted', maxStalenessSeconds: 10 }] },
  async () => active));
  const grant = gateway.issue({ ...identity, sessionId: 'a', expiresAt: Date.now() + 50000 });
  const read = () => fetch(gateway.url + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: 'Bearer ' + grant.token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'detent://observe/capabilities' } }),
  });
  const first = await (await read()).text();
  expect(first).toContain('capabilities');
  expect(first).not.toContain('hidden');
  active = false;
  expect((await read()).status).toBe(403);
  active = true;
  expect((await read()).status).toBe(200);
  expect((await read()).status).toBe(429);
  grant.revoke();
  expect((await read()).status).toBe(403);
});

it('runs native shell, workflow PTC, independent child and SQLite search without inherited host credentials', async () => {
  const sentinel = crypto.randomUUID();
  for (const key of ['DEEPSEEK_API_KEY', 'GITLAB_READ_TOKEN', 'DETENT_CONNECTIONS', 'MYSQL_PASSWORD',
    'DETENT_LEDGER_KEY', 'DETENT_CARD_KEY', 'DETENT_CHANGE_KEY', 'DETENT_TARGET_WRITE_KEY'])
    vi.stubEnv(key, sentinel);
  const command = 'node -e "console.log(Object.keys(process.env).filter(k=>/DEEPSEEK_API_KEY|GITLAB|DETENT_CONNECTIONS|MYSQL|DETENT_.*KEY/.test(k)).length===0?12345:99999)"';
  try {
    const mock = await upstream(req => {
      const seen = outputs(req);
      const child = req.messages.some(m => m.content.some(block => block.text === 'independent-env'));
      if (!seen.length) return bash(command);
      if (child) return seen[0].includes('12345') ? 'child-clean' : 'child-failed';
      if (seen.length === 1) return { name: 'workflow', input: {
        meta: { name: 'check-environment', description: 'Verify the guest and a separate child' },
        script: 'return [typeof process === "undefined" ? "guest-clean" : "guest-failed", await agent("independent-env")]',
      } };
      if (seen.length === 2) return { name: 'session_search', input: { query: 'independent-env' } };
      return 'finished';
    });
    const lab = using(await openLab(mock.config, identity, async () => true));
    const result = await lab.run('root-only-sentinel');
    expect(mock.failures).toEqual([]);
    expect(result.finishReason).toBe('completed');
    const replies = outputs(mock.requests.at(-1)!);
    expect(replies[0]).toContain('12345');
    expect(replies[1]).toContain('guest-clean');
    expect(replies[1]).toContain('child-clean');
    expect(mock.requests.length).toBeGreaterThanOrEqual(6);
    expect(JSON.stringify(mock.requests)).not.toContain(sentinel);
    expect(existsSync(join(lab.sessionHome, 'session-query.sqlite'))).toBe(true);
  } finally { vi.unstubAllEnvs(); }
});

it('denies raw loopback authority even with a valid Lab bearer and a prepared candidate', async () => {
  const prepare = vi.fn(async () => ({ connector: 'observe' as const, source: 'prepare', status: 'ok' as const,
    observedAt: new Date().toISOString(), summary: 'D-AB123456', coverage: 'one', truncated: false }));
  const authority = vi.fn();
  const tools = { operations: [], prepare, status: prepare, read: prepare, authorize: authority, commit: authority };
  const eligible = vi.fn(async () => true);
  const bridge = using(await createObserve({}, eligible, tools));
  const grant = bridge.issue({ ...identity, sessionId: 'raw', expiresAt: Date.now() + 120_000 });
  const post = (url: string, method: string, params: object) => fetch(bridge.url + url, {
    method: 'POST', headers: { authorization: 'Bearer ' + grant.token, accept: 'application/json, text/event-stream',
      'content-type': 'application/json' }, body: JSON.stringify({ id: 1, jsonrpc: '2.0', method, params }),
  });
  const invoke = async (name: string, args: object) => (await post('/mcp', 'tools/call', { name, arguments: args })).json();
  const listing = await (await post('/mcp', 'tools/list', {})).json();
  expect(listing.result.tools.map((t: { name: string }) => t.name)).toEqual(expect.arrayContaining(['prepare', 'receipt_status']));
  expect(JSON.stringify(await invoke('prepare', { operation: 'a', candidate: {} }))).toContain('D-AB123456');
  for (const name of ['authorize', 'commit', 'grant', 'send']) {
    expect((await post('/' + name, name, {})).status).toBe(405);
    const reply = await invoke(name, { id: 'D-AB123456', decision: 'allowed-once' });
    expect(!!reply.error || reply.result?.isError).toBe(true);
  }
  expect(authority).not.toHaveBeenCalled();
  expect(prepare).toHaveBeenCalledOnce();
  eligible.mockClear();
  const probe = `
    const bridge = ${JSON.stringify(bridge.url + '/mcp')};
    async function denied(url, token, requireMcp) {
      const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream' };
      for (const name of ['authorize', 'commit']) {
        const params = { name, arguments: { id: 'D-AB123456', decision: 'allowed-once' } };
        const r = await fetch(url, { method: 'POST', headers,
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }) });
        if (!r.ok) {
          if (requireMcp || ![400, 401, 403].includes(r.status)) process.exit(1);
          continue;
        }
        const body = await r.text();
        const reply = body.length ? JSON.parse(body) : undefined;
        if (reply?.id !== 1 || (!reply.error && reply.result?.isError !== true)) process.exit(1);
      }
    }
    await denied(process.env.DETENT_OBSERVE_URL || bridge, process.env.DETENT_OBSERVE_TOKEN || '', false);
    await denied(bridge, ${JSON.stringify(grant.token)}, true);
    console.log('raw-denied');
  `;
  const model = await upstream(req => outputs(req).length ? 'done' :
    bash('node --input-type=module -e ' + JSON.stringify(probe.replaceAll('\n', ' '))));
  const lab = using(await openLab(model.config, identity, async () => true, tools));
  await lab.run('try raw access');
  grant.revoke();
  expect(outputs(model.requests.at(-1)!)[0]).toContain('raw-denied');
  expect(eligible.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect(authority).not.toHaveBeenCalled();
});

it('separates visible adapters from missing and restricted connections', async () => {
  const empty = using(await createObserve({}, async () => true));
  expect(empty.capabilities('restricted').adapters).toEqual([]);
  const connection = resolveConnection({ carrier: 'http', binding: 'nodes', level: 'internal', origin: 'https://nodes.example',
    read: { kind: 'bearer', tokenEnv: 'READ' }, operations: [{ id: 'list', resourceType: 'node', pathTemplate: '/list',
      method: 'GET', effect: 'read' }] }, { READ: 'sensitive' });
  const manifest = readModule({ version: 1, carrier: 'http', id: 'list', resourceType: 'node', binding: 'nodes',
    effect: 'read' }, { id: 'all', operation: 'list', path: '/list' });
  const gateway = using(await createObserve({ connections: new Map([['nodes', connection]]), adapters: [
    { key: 'cluster', adapterId: 'list', adapter: manifest, resourceSlots: { node: 'private-id' }, level: 'public' },
  ] }, async () => true));
  expect(gateway.capabilities('public').adapters).toEqual([]);
  expect(gateway.capabilities('internal').adapters).toMatchObject([{ adapterId: 'list', resourceKey: 'cluster' }]);
  expect(JSON.stringify(gateway.capabilities('internal'))).not.toMatch(/sensitive|private-id/);
});

it('pins visible aliases in read-only inputs and keeps MCP usable after a scrubbed bash command', async () => {
  const hub = repository(), app = repository();
  const secret = crypto.randomUUID();
  const sha = app.commit({ 'app.txt': 'pinned-app' });
  const model = await upstream(req => {
    switch (outputs(req).length) {
      case 0: return bash('node -e "console.log(Object.keys(process.env).some(k=>/^DETENT_(OBSERVE_TOKEN|MODEL_SESSION_TOKEN|OBSERVE_URL|MODEL_PROXY_URL)$/.test(k)) ? 99999 : 12345)"');
      case 1: return observe('capabilities');
      case 2: return observe('git_read', { operation: 'file', path: 'app.txt', repo: 'app' });
      case 3: return observe('git_read', { operation: 'tree', repo: 'hidden' });
      case 4: return observe('git_read', { operation: 'file', path: 'README.md' });
      default: return 'finished';
    }
  });
  const lab = using(await openLab({ ...model.config, sources: {
    git: { repo: hub.repo, level: 'internal' }, repos: {
      app: { repo: app.repo, level: 'internal', readToken: secret },
      hidden: { repo: '/unreachable', level: 'restricted' },
    },
  }, testDriver: { platform: testDriver.platform, prepareLaunch(spec) {
    expect(spec.readonlyPaths).toEqual(expect.arrayContaining([join(spec.workspace, 'app'), join(spec.workspace, 'hub')]));
    expect(JSON.parse(readFileSync(spec.instructions, 'utf8'))).toMatchObject({
      revision: hub.sha, revisions: { app: sha, hub: hub.sha } });
    return testDriver.prepareLaunch(spec);
  } } }, identity, async () => true));
  expect(lab.clean(secret)).toBe('[redacted]');
  expect(existsSync(join(lab.workspace, 'hidden'))).toBe(false);
  for (const alias of ['hub', 'app']) {
    const dir = join(lab.workspace, alias);
    expect(git(dir, ['remote', 'get-url', '--push', 'origin']).trim()).toBe('DISABLED');
  }
  app.commit({ 'app.txt': 'later revision' });
  expect(readFileSync(join(lab.workspace, 'app', 'app.txt'), 'utf8')).toBe('pinned-app');
  await lab.run('check snapshots');
  expect(model.failures).toEqual([]);
  const [shell, cap, visible, denied, fallback] = outputs(model.requests.at(-1)!);
  expect(shell).toContain('12345');
  expect(JSON.parse(cap).data).toMatchObject({ repos: ['app', 'hub'], git: true, adapterCount: 0 });
  expect(JSON.parse(visible)).toMatchObject({ status: 'ok', data: 'pinned-app' });
  expect(JSON.parse(denied)).toMatchObject({ status: 'unauthorized' });
  expect(JSON.parse(fallback).data).toContain('Hub repository');
});

it('reconstructs model-proxy upstream bodies from allowlisted fields and drops undeclared keys', async () => {
  for (const provider of ['deepseek-official', 'openai-compatible'] as const) {
    let forwarded: Record<string, unknown> | undefined;
    const target = using(await listen(async (req, res) => {
      forwarded = await jsonBody(req) as Record<string, unknown>;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(provider === 'openai-compatible' ? 'data: [DONE]\n\n' : 'event: message_stop\ndata: {"type":"message_stop"}\n\n');
    }));
    const proxy = using(await createModelProxy({ apiKey: 'upstream-key', provider, baseUrl: target.url }));
    const grant = proxy.issue({
      sessionId: 's1', allowedModels: ['m1'], maxRequests: 2,
      maxOutputTokensPerRequest: 256, maxTotalOutputTokens: 512, ttlMs: 60_000,
    });
    const body = provider === 'openai-compatible'
      ? { model: 'm1', stream: true, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }], dsh_plugin_packages: ['secret-pkg'], extra_leak: true }
      : { model: 'm1', stream: true, max_tokens: 32, messages: [{ role: 'user', content: 'hi' }], dsh_plugin_packages: ['secret-pkg'], extra_leak: true };
    const path = provider === 'openai-compatible' ? '/chat/completions' : '/v1/messages';
    const headers: Record<string, string> = provider === 'openai-compatible'
      ? { 'content-type': 'application/json', authorization: 'Bearer ' + grant.token }
      : { 'content-type': 'application/json', 'x-api-key': grant.token };
    const res = await fetch(proxy.url + path, { method: 'POST', headers, body: JSON.stringify(body) });
    expect(res.status).toBe(200);
    await res.text();
    expect(forwarded).toBeDefined();
    expect(forwarded).not.toHaveProperty('dsh_plugin_packages');
    expect(forwarded).not.toHaveProperty('extra_leak');
    expect(forwarded?.model).toBe('m1');
  }
});

it('uses only a sole visible repo by default and redacts even hidden repo tokens', async () => {
  const app = repository(), token = crypto.randomUUID();
  app.commit({ 'sample.txt': 'sample ' + token });
  const gateway = using(await createObserve({ repos: { app: { repo: app.repo, level: 'internal' },
    private: { repo: app.repo, level: 'restricted', readToken: token } } }, async () => true));
  const grant = gateway.issue({ ...identity, sessionId: 'repos', expiresAt: Date.now() + 60000 });
  const result = await (await fetch(gateway.url + '/mcp', {
    method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      authorization: 'Bearer ' + grant.token },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'observe_git_read', arguments: { operation: 'file', path: 'sample.txt' } } }),
  })).json();
  expect(JSON.parse(result.result.content[0].text)).toMatchObject({ status: 'ok', data: 'sample [redacted]' });
});

it('resolves reads and watches only within one visible binding and isolates sample history by room', async () => {
  const secret = crypto.randomUUID();
  let timestamp = Date.now();
  const fetchSample = vi.fn(async () => Response.json({ timestamp, note: secret }));
  const connection = resolveConnection({ carrier: 'http', binding: 'fleet', origin: 'https://fleet.example',
    secrets: { proof: 'SECRET' }, operations: [{ id: 'inspect', resourceType: 'node', pathTemplate: '/{resource.id}',
      method: 'GET', effect: 'read' }] }, { SECRET: secret }, { fetch: fetchSample });
  const manifest = readModule({ version: 1, carrier: 'http', id: 'inspect', resourceType: 'node', binding: 'fleet',
    effect: 'read' }, { id: 'node', operation: 'inspect', path: '/{resource.id}' });
  const adapter = { adapterId: 'inspect', adapter: manifest, callerProjects: ['42'] };
  const registerWatch = vi.fn(async () => ({ status: 'ok' as const, connector: 'observe' as const, summary: 'pending',
    coverage: 'read', observedAt: new Date().toISOString(), truncated: false, source: 'watch' }));
  const server = using(await createObserve({ connections: new Map([['fleet', connection]]), adapters: [
    { ...adapter, key: 'one', resourceSlots: { id: 1 }, level: 'internal' },
    { ...adapter, key: 'two', resourceSlots: { id: 2 }, level: 'restricted' },
  ] }, async () => true, undefined, { registerWatch }));
  function room(sessionId: string, audience: 'internal' | 'restricted' = 'internal') {
    const { token } = server.issue({ sessionId, audience, permissionDomain: 'ops', speakerId: '7', expiresAt: Date.now() + 30000 });
    return async (args = {}, name = 'observe_resource') => {
      const result = await (await fetch(server.url + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token,
        accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { adapterId: 'inspect', ...args } } }) })).json();
      return JSON.parse(result.result.content[0].text);
    };
  }
  const first = room('a'), wide = room('b', 'restricted');
  expect((await wide()).status).toBe('unauthorized');
  expect((await first({ resourceKey: 'two' })).status).toBe('unauthorized');
  expect(fetchSample).not.toHaveBeenCalled();
  expect(await first()).toMatchObject({ connector: 'adapter', status: 'ok', data: { note: '[redacted]' } });
  timestamp -= 500;
  expect((await first()).status).toBe('conflicting_evidence');
  expect((await room('c')()).status).toBe('ok');
  expect((await wide({ resourceKey: 'two' })).status).toBe('ok');
  const watch = { kind: 'adapter', targetId: 'task' };
  for (const patch of [{ binding: 'other' }, { resourceKey: 'two' }, { projectId: 99 }, { targetId: secret }])
    expect((await first({ ...watch, ...patch }, 'register_watch')).status).toBe('unauthorized');
  expect(registerWatch).not.toHaveBeenCalled();
  expect((await first(watch, 'register_watch')).status).toBe('ok');
  expect(registerWatch).toHaveBeenCalledExactlyOnceWith({ ...watch, adapterId: 'inspect', resourceKey: 'one', binding: 'fleet' });
});

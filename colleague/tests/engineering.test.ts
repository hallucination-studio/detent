import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { Agent, createServer, request } from 'node:http';
import type { Socket } from 'node:net';
import { duplexPair } from 'node:stream';
import { text } from 'node:stream/consumers';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { assertSupportedJsonSchema, validateJsonSchemaValue, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import { expect, it, vi, type TestContext } from 'vitest';
import { parseDocument } from 'yaml';
import { apply as completion } from '../engineering/completion.ts';
import { apply as gateway, COLLEAGUE_GATEWAY_TOOL_NAMES, DETENT_GATEWAY_TOOL_NAMES } from '../engineering/gateway.ts';
import { gatewayActionRequestSchema, gatewayCallMetaSchema, watchSpecSchema } from '../../executor/contracts.ts';
import { assertProfileExcludesForbiddenPlugins, installProfile } from '../profile.ts';
import { isSafeSkillRelPath, stageHubSkills } from '../../executor/lab/skills.ts';

it('selects only the PTC registry while keeping forbidden plugins disabled', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  assertProfileExcludesForbiddenPlugins(patch);
  const overrides: { id?: string; disabled?: boolean }[] = parseDocument(patch).toJS();
  expect(overrides).toEqual(expect.arrayContaining([
    { id: 'fs-observation-policy', disabled: false },
    { id: 'agent-team', disabled: true },
    { id: 'tool-agent-team', disabled: true },
    { id: 'spill-policy', config: { maxInlineTokens: 12500 } },
    { id: 'session-query-sqlite', config: { path: ':memory:', openAt: 'first-search' } },
    { id: 'session-persistence-jsonl', config: expect.objectContaining({ compression: 'none' }) },
  ]));
  expect(patch).not.toContain('tool-ask-user');
  expect(overrides.filter(row => row.id?.startsWith('tool-registry-'))).toEqual([
    { id: 'tool-registry-native', disabled: true },
    { id: 'tool-registry-ptc', disabled: false },
  ]);
});

it('boots the installed profile in the stock SDK without credentials or network', async () => {
  const home = mkdtempSync(join(tmpdir(), 'profile-'));
  const context = join(home, 'context');
  writeFileSync(context, '{}');
  const harness = new DeepSeekHarness({ dshHome: home, profile: 'colleague', model: 'deepseek-flash',
    processCwd: home, cwd: home, env: { PATH: '/usr/bin:/bin', HOME: home, DETENT_CONTEXT_FILE: context,
      DETENT_MODEL_PROXY_URL: 'http://127.0.0.1:1', DSH_TELEMETRY_DISABLED: '1' } });
  try {
    const profile = installProfile(home, join(home, 'plugins'));
    const patch = readFileSync(join(profile, 'cordis.patch.yml'), 'utf8');
    expect(JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8')).dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base']);
    expect(patch).not.toContain('DEEPSEEK_API_KEY');
    expect(patch).toMatch(/^- id: permission\n  disabled: true$/m);
    expect([...patch.matchAll(/- id: (colleague-[\w-]+)/g)].map(match => match[1])).toEqual([
      'colleague-soul', 'colleague-context', 'colleague-gateway', 'colleague-completion',
    ]);
    await harness.start();
  } finally { await harness.close(); rmSync(home, { recursive: true, force: true }); }
});

it('stages nested hub skill files', () => {
  const root = mkdtempSync(join(tmpdir(), 'detent-skills-'));
  try {
    const dest = join(root, 'skills');
    expect(isSafeSkillRelPath('templates/release.md')).toBe(true);
    expect(isSafeSkillRelPath('../escape.md')).toBe(false);
    expect(isSafeSkillRelPath('.git/config')).toBe(false);
    const staged = stageHubSkills(dest, [{
      name: 'release-flow',
      markdown: '---\nname: release-flow\ndescription: Guided release\n---\nBody',
      files: {
        'templates/checklist.md': '# checklist',
        'references/topology.md': '# topology',
      },
      scripts: { 'render.sh': '#!/bin/sh\necho ok\n' },
    }]);
    expect(staged).toEqual(['release-flow']);
    expect(readFileSync(join(dest, 'release-flow/templates/checklist.md'), 'utf8')).toBe('# checklist');
    expect(readFileSync(join(dest, 'release-flow/references/topology.md'), 'utf8')).toBe('# topology');
    expect(readFileSync(join(dest, 'release-flow/scripts/render.sh'), 'utf8')).toContain('echo ok');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('exposes PTC-compatible input and output schemas for every gateway tool', () => {
  const tools = new Map<string, ToolDefinition>();
  const ctx = { on: vi.fn(), systemPrompt: { context: vi.fn() },
    tools: { register: (tool: ToolDefinition) => tools.set(tool.name, tool) } } as unknown as Parameters<typeof gateway>[0];
  gateway(ctx);
  expect([...tools.keys()]).toEqual(COLLEAGUE_GATEWAY_TOOL_NAMES);
  expect(DETENT_GATEWAY_TOOL_NAMES).toHaveLength(8);
  expect(tools.get('enter_plan_mode')!.parameters).toMatchObject({ properties: { reason: { type: 'string' } } });
  for (const tool of tools.values()) {
    assertSupportedJsonSchema(tool.parameters);
    assertSupportedJsonSchema(tool.output.schema);
  }
  const wait = { properties: { waitSeconds: { type: 'integer' } } };
  expect(tools.get('detent_watch')!.parameters).toMatchObject({ properties: {
    watch: wait, watches: { items: wait },
  } });
});

const sessionToken = 'gateway-test-session-7';
const proposalId = 'D-1234ABCD';

async function nativeGateway(t: TestContext, planMode?: object, agent?: object) {
  const tools = new Map<string, ToolDefinition>();
  gateway({ get: (name: string) => name === 'planMode' ? planMode : undefined,
    tools: { register: (tool: ToolDefinition) => tools.set(tool.name, tool) } } as unknown as Parameters<typeof gateway>[0]);
  expect([...tools.keys()]).toEqual(COLLEAGUE_GATEWAY_TOOL_NAMES);
  const calls: { route: string; authorization?: string; body?: unknown }[] = [];
  const reply = { status: 200, value: {} as unknown, before: () => {} };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    calls.push({ route: req.method + ' ' + req.url, authorization: req.headers.authorization,
      ...(raw && { body: JSON.parse(raw) }) });
    reply.before();
    const data = req.url === '/v1/services' ? [{ id: 'svc', kind: 'git' }] : reply.value;
    res.writeHead(reply.status, { 'content-type': 'application/json' }).end(typeof data === 'string' ? data : JSON.stringify(data));
  });
  t.onTestFinished(() => { server.close(); server.closeAllConnections(); });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('NO_LOOPBACK_PORT');
    vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:' + address.port);
  } catch (error) {
    const e = error as NodeJS.ErrnoException;
    if (e.code !== 'EPERM' || e.syscall !== 'listen') throw error;
    // Exercise the same HTTP handler on a paired stream when the outer sandbox denies listeners.
    const agent = new Agent();
    agent.createConnection = () => {
      const [client, peer] = duplexPair();
      server.emit('connection', peer);
      return client as Socket;
    };
    t.onTestFinished(() => agent.destroy());
    vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:1');
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const req = new Request(input, init);
      const call = request(req.url, { agent, method: req.method, headers: Object.fromEntries(req.headers), signal: req.signal });
      const response = once(call, 'response');
      call.end(await req.text());
      const [res] = await response;
      const responseHeaders = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) for (const item of v) responseHeaders.append(k, String(item));
        else if (typeof v === 'string') responseHeaders.set(k, v);
      }
      return new Response(await text(res), { status: res.statusCode, headers: responseHeaders });
    });
  }
  vi.stubEnv('DETENT_GATEWAY_TOKEN', sessionToken);
  vi.stubEnv('DETENT_CONTEXT_FILE', undefined);
  async function call(name: string, args: object, signal = new AbortController().signal) {
    const tool = tools.get(name)!;
    expect(tool.host).toBe('independent');
    const result = await tool.execute(args, { signal, agent } as ToolRunContext);
    expect(validateJsonSchemaValue(tool.output.schema, result)).toEqual([]);
    expect(tool.output.render(args, result as Parameters<typeof tool.output.render>[1])).toEqual([
      { type: 'text', text: JSON.stringify(result) },
    ]);
    return result;
  }
  return { call, calls, tools, reply };
}

it('enters native planning and refuses mutations before any network or file work', async t => {
  const agent = { session: { header: {} } };
  const state = { active: false, pending: false };
  const planMode = { get: () => state, set: vi.fn((_agent, value) => { state.pending = value; }) };
  const { call, calls, reply } = await nativeGateway(t, planMode, agent);
  reply.value = { ok: true, planMode: true };
  reply.before = () => { expect(planMode.set).not.toHaveBeenCalled(); };
  expect(await call('enter_plan_mode', { reason: 'compare two approaches' })).toEqual({ status: 'ok', planMode: true });
  expect(planMode.set).toHaveBeenCalledExactlyOnceWith(agent, true);
  reply.before = () => {};
  expect(calls).toEqual([{ route: 'POST /v1/plan-mode', authorization: 'Bearer ' + sessionToken, body: { active: true } }]);
  for (const active of [false, true]) {
    Object.assign(state, { active, pending: !active });
    for (const [name, args] of [
      ['detent_http', { method: 'POST', path: '/', readOnly: true }],
      ['detent_http', { method: 'GET', path: '/', readOnly: false }],
      ['detent_git', { action: 'push_files', params: {} }],
      ['detent_ssh', { command: 'restart' }], ['detent_ssh', { command: 'read', readOnly: true, stdin: '' }],
      ['detent_cli', { args: ['write'], bundleDir: 'missing' }], ['detent_cli', { args: [], readOnly: true, stdin: 'x' }],
      ['detent_cli', { args: [], readOnly: true, env: { FOO: 'x' } }],
    ] as const) expect(await call(name, { serviceId: 'svc', ...args })).toEqual({
      outcome: 'denied', tier: 'DENY', error: 'PLAN_MODE_READ_ONLY',
    });
  }
  expect(calls).toHaveLength(1);
  reply.value = { outcome: 'executed', read: true, status: 200 };
  for (const [name, args] of [
    ['detent_http', { method: 'GET', path: '/' }], ['detent_http', { method: 'HEAD', path: '/' }],
    ['detent_git', { action: 'api_get', params: { path: '/' } }], ['detent_sql', { sql: 'select 1' }],
    ['detent_ssh', { command: 'read', readOnly: true }], ['detent_cli', { args: [], readOnly: true }],
  ] as const) expect(await call(name, { serviceId: 'svc', ...args })).toEqual(reply.value);
  expect(calls).toHaveLength(7);
});

it.for([undefined, { options: { subagentDepth: 1 } }, { session: { header: { delegationDepth: 1 } } },
  { session: { header: { origin: 'subagent' } } }])('refuses plan entry without a root agent %j', async (agent, t) => {
  const planMode = { set: vi.fn() };
  const { call, calls } = await nativeGateway(t, planMode, agent);
  expect(await call('enter_plan_mode', {})).toEqual({ status: 'denied', planMode: false });
  expect(planMode.set).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
});

it('checks the gateway at each turn stop without messages, tool events or command text', async t => {
  const { calls, reply } = await nativeGateway(t);
  const on = vi.fn();
  completion({ on } as unknown as Parameters<typeof completion>[0]);
  expect(on).toHaveBeenCalledExactlyOnceWith('agent/turn-stopping', expect.any(Function));
  const agent = { steer: vi.fn() };
  const stop = (turn: number) => on.mock.calls[0][1]({ agent, turn, signal: new AbortController().signal });
  reply.value = { lastConfirmedMutationAt: new Date().toISOString(), lastConfirmedProposalId: proposalId };
  await stop(1);
  await stop(1);
  await stop(2);
  expect(calls).toEqual(Array(3).fill({ route: 'GET /v1/read-mark', authorization: 'Bearer ' + sessionToken }));
  expect(agent.steer).toHaveBeenCalledTimes(2);
  expect(agent.steer.mock.calls[0][0]).toMatchObject({ source: { kind: 'colleague-check' },
    content: [{ type: 'text', text: expect.stringContaining(proposalId) }] });
});

it('discovers session services and read marks and scrubs nested plain JSON, including special keys', async t => {
  const { call, calls, reply } = await nativeGateway(t);
  const mark = { lastReadAt: new Date().toISOString(), pendingProposalIds: [proposalId] };
  reply.value = mark;
  expect(await call('detent_services', {})).toEqual({ services: [{ id: 'svc', kind: 'git' }], readMark: mark });
  expect(await call('detent_services', { includeReadMark: false })).toEqual({ services: [{ id: 'svc', kind: 'git' }] });
  expect(calls.map(c => c.route)).toEqual(['GET /v1/services', 'GET /v1/read-mark', 'GET /v1/services']);
  expect(calls.every(c => c.authorization === 'Bearer ' + sessionToken)).toBe(true);
  vi.stubEnv('DETENT_GATEWAY_TOKEN', 'second-session');
  reply.value = { outcome: 'executed', data: {
    ['__proto__']: { Cookie: 'sensitive' }, password: 'sensitive', 'X-API-Key': 'sensitive', refresh_token: 'sensitive',
    'second-session': ['second-session', 'Bearer sensitive', 'https://user:sensitive@example.org', 'sk-sensitive',
      'glpat-sensitive', 'eyJaaa.sensitive.test', '-----BEGIN PRIVATE KEY-----sensitive-----END PRIVATE KEY-----'],
  } };
  const value = await call('detent_sql', { serviceId: 'svc', sql: 'select 1' }) as { data: object };
  expect(calls.at(-1)?.authorization).toBe('Bearer second-session');
  expect(Object.getPrototypeOf(value.data)).toBe(Object.prototype);
  expect(Object.hasOwn(value.data, '__proto__')).toBe(true);
  expect(value.data).toMatchObject({ password: '[redacted]', 'X-API-Key': '[redacted]', refresh_token: '[redacted]' });
  expect(JSON.stringify(value)).not.toMatch(/sensitive|second-session/);
});

it('sends contract-valid requests for all carriers, keeps metadata separate and projects compact approvals', async t => {
  const { call, calls, reply, tools } = await nativeGateway(t);
  const serviceId = 'svc';
  const http = { serviceId, method: 'GET', path: '/value' };
  const git = { serviceId, action: 'api_get', params: { path: '/projects/1', query: { per_page: 20 } } };
  const sql = { serviceId, sql: 'select ?, ?, ?, ?', params: [1, false, null, 'ok'] };
  const ssh = { serviceId, command: 'uptime', targetHost: 'host', assetId: '1', account: 'reader',
    mintParams: { ttl: 60 }, stdin: '', readOnly: true };
  const cli = { serviceId, args: ['info'], cwd: 'dir', stdin: 'in', env: { LINES: 2 } };
  reply.value = { outcome: 'executed', status: 200, read: true };
  const meta = { project: 'demo', precheck: { carrier: 'http', serviceId, path: '/version', query: { id: 1 } } };
  expect(await call('detent_http', { ...http, query: { page: 1, verbose: false }, headers: { Count: 2 }, meta })).toEqual(reply.value);
  expect(calls[0].body).toEqual({ request: { carrier: 'http', ...http, query: { page: '1', verbose: 'false' }, headers: { Count: '2' } },
    meta: { ...meta, precheck: { ...meta.precheck, query: { id: '1' } } } });
  await call('detent_git', { ...git, meta: {} });
  expect(calls[1].body).toEqual({ request: { carrier: 'git', serviceId, action: 'api_get', path: '/projects/1', query: { per_page: '20' } } });
  await call('detent_ssh', ssh);
  expect(calls[2].body).toEqual({ request: { carrier: 'ssh', ...ssh } });
  await call('detent_sql', sql);
  expect(calls[3].body).toEqual({ request: { carrier: 'sql', ...sql } });
  await call('detent_cli', cli);
  expect(calls[4].body).toEqual({ request: { carrier: 'cli', ...cli, env: { LINES: '2' } } });
  const push = { serviceId, action: 'push_files', params: { repo: 1, branch: 'work', baseSha: 'a'.repeat(40),
    commitMessage: 'change', changes: [{ path: 'sample', content: 'value' }] } };
  const scope = { project: 'demo', environment: 'dev', resourceScope: 'repo', minApprovers: 1 };
  const gated = { outcome: 'gated', tier: 'GATED', proposal: { id: proposalId, ...scope, frozenRequest: push } };
  reply.value = { outcome: 'denied', tier: 'DENY', reason: 'WRONG_SERVICE',
    issues: [{ path: 'meta.precheck.carrier', code: 'WRONG_SERVICE', expectedCarrier: 'git', providedCarrier: 'http' }] };
  for (const [name, args] of [['detent_http', http], ['detent_git', push], ['detent_cli', cli]] as const)
    expect(await call(name, { ...args, meta })).toEqual(reply.value);
  reply.value = gated;
  const summary = { outcome: 'gated', tier: 'GATED', proposalId, status: 'gated', ...scope };
  expect(await call('detent_git', push)).toEqual({ ...summary, awaitingTurnExit: true });
  const receipt = { proposalId, status: 'confirmed' };
  reply.value = { ...gated, receipt, autoApproved: true };
  expect(await call('detent_git', push)).toEqual({ ...summary, receipt, autoApproved: true });
  for (const { route, body } of calls) {
    expect(route).toBe('POST /v1/dispatch');
    const { request, meta } = body as { request: unknown; meta?: unknown };
    gatewayActionRequestSchema.parse(request);
    if (meta) gatewayCallMetaSchema.parse(meta);
  }
  for (const [name, args, safe] of [
    ['detent_http', http, true], ['detent_http', { ...http, method: 'POST' }, false],
    ['detent_git', git, true], ['detent_git', push, false], ['detent_sql', sql, true],
    ['detent_ssh', ssh, true], ['detent_cli', cli, false], ['detent_cli', { ...cli, readOnly: true }, true],
    ['detent_services', {}, true], ['detent_proposal', { action: 'cancel' }, false], ['detent_watch', { action: 'list' }, true],
  ] as const) expect(tools.get(name)?.isConcurrencySafe?.(args)).toBe(safe);
});

it('routes proposals and combined watches with validated IDs, scalar maps and no credential headers', async t => {
  const { call, calls, reply } = await nativeGateway(t);
  reply.value = [{ proposalId }];
  expect(await call('detent_proposal', { action: 'list' })).toEqual(reply.value);
  for (const action of ['status', 'cancel']) {
    reply.value = { proposalId, canceled: action === 'cancel' };
    expect(await call('detent_proposal', { action, proposalId: proposalId.toLowerCase() })).toEqual(reply.value);
  }
  const watch = { kind: 'timer', targetId: '10', waitSeconds: 0 };
  const poll = { kind: 'http_poll', targetId: 'wait', path: '/value', serviceId: 'svc', waitSeconds: 120,
    query: { page: 2 }, headers: { Enabled: false }, expectedValue: { done: true }, barrier: { groupId: 'g', mode: 'all' } };
  const mr = { kind: 'gitlab_mr', targetId: '2', projectId: 1, repo: 'org/repo' };
  reply.value = [{ watchId: 'w-1' }];
  await call('detent_watch', { action: 'add', watch, watches: [poll, mr] });
  const watches = [watch, { ...poll, query: { page: '2' }, headers: { Enabled: 'false' } }, mr];
  watches.forEach(item => watchSpecSchema.parse(item));
  expect(calls[3].body).toEqual({ watches });
  expect(await call('detent_watch', { action: 'list' })).toEqual(reply.value);
  await call('detent_watch', { action: 'cancel', watchId: 'w-1' });
  for (const name of ['Authorization', 'Proxy-Authorization', 'cookie', 'PRIVATE-TOKEN', 'X-API-Key']) {
    const headers = { [name]: 'denied' };
    expect(await call('detent_http', { serviceId: 'svc', method: 'GET', path: '/', headers })).toEqual({ error: 'FORBIDDEN_HEADER' });
    expect(await call('detent_watch', { action: 'add', watch: { ...poll, headers } })).toEqual({ error: 'FORBIDDEN_HEADER' });
  }
  expect(await call('detent_proposal', { action: 'cancel', proposalId: '../' })).toHaveProperty('error');
  expect(await call('detent_watch', { action: 'cancel', watchId: '..' })).toHaveProperty('error');
  expect(calls.map(c => c.route)).toEqual(['GET /v1/receipts', 'GET /v1/receipt/' + proposalId.toLowerCase(), 'POST /v1/cancel/' + proposalId.toLowerCase(),
    'POST /v1/watches', 'GET /v1/watches', 'DELETE /v1/watches/w-1']);
});

it('denies HTTP and Git downloads before dispatch or file writes while planning', async t => {
  const { call, calls, reply } = await nativeGateway(t, { get: () => ({ active: true }) }, {});
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'plan-download-')));
  t.onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  const context = join(workspace, 'context.json');
  writeFileSync(context, JSON.stringify({ lab: { workspace } }));
  vi.stubEnv('DETENT_CONTEXT_FILE', context);
  const outputFile = join(workspace, 'existing');
  writeFileSync(outputFile, 'original');
  reply.value = { outcome: 'executed', status: 200, data: Buffer.from('replacement').toString('base64') };
  for (const [name, args] of [
    ['detent_http', { method: 'GET', path: '/file' }],
    ['detent_http', { method: 'HEAD', path: '/file' }],
    ['detent_git', { action: 'api_get', params: { path: '/file' } }],
  ] as const) {
    expect(await call(name, { serviceId: 'svc', outputFile, ...args })).toEqual({
      outcome: 'denied', tier: 'DENY', error: 'PLAN_MODE_READ_ONLY',
    });
    expect(readFileSync(outputFile, 'utf8')).toBe('original');
  }
  expect(calls).toHaveLength(0);
});

it('keeps local files inside the session roots before dispatch and after the response', async t => {
  const { call, calls, reply } = await nativeGateway(t);
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'native-gateway-')));
  t.onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  const [workspace, tmpDir, hub, snapshot, outside] = ['work', 'tmp', 'hub', 'snapshot', 'outside'].map(name => join(root, name));
  for (const dir of [workspace, tmpDir, hub, snapshot, outside]) mkdirSync(dir);
  const http = { serviceId: 'svc', method: 'GET', path: '/file' };
  const cli = { serviceId: 'svc', args: ['run'] };
  expect(await call('detent_http', { ...http, outputFile: 'x' })).toEqual({ error: 'LAB_PATH_UNAVAILABLE' });
  const context = join(root, 'context.json');
  writeFileSync(context, JSON.stringify({ lab: { workspace, tmpDir }, hub: { path: hub }, repoSnapshots: [{ path: snapshot }] }));
  vi.stubEnv('DETENT_CONTEXT_FILE', context);
  const data = Buffer.from([0, 1, 255]);
  const executed = { outcome: 'executed', status: 200, data: data.toString('base64') };
  reply.value = executed;
  const savedTo = join(workspace, 'out/file');
  expect(await call('detent_http', { ...http, outputFile: 'out/file' })).toEqual({ ...executed, data: {
    savedTo, bytes: 3, sha256: createHash('sha256').update(data).digest('hex'),
  } });
  expect(calls[0].body).toEqual({ request: { carrier: 'http', ...http, responseMode: 'base64' } });
  expect(readFileSync(savedTo)).toEqual(data);
  reply.value = { ...executed, data: 'text' };
  await call('detent_git', { serviceId: 'svc', action: 'api_get', params: { path: '/sample' },
    outputFile: join(tmpDir, 'file'), responseMode: 'text' });
  expect(readFileSync(join(tmpDir, 'file'), 'utf8')).toBe('text');
  mkdirSync(join(hub, 'pkg'));
  writeFileSync(join(hub, 'pkg/a'), 'hello');
  writeFileSync(join(hub, 'pkg/b'), data);
  writeFileSync(join(snapshot, 'data'), data);
  await call('detent_cli', { ...cli, bundleDir: join(hub, 'pkg') });
  expect(calls[2].body).toMatchObject({ request: { bundle: [
    { path: 'a', encoding: 'utf8', content: 'hello' }, { path: 'b', encoding: 'base64', content: executed.data },
  ] } });
  const upload = (filePath: string) => call('detent_http', { ...http, method: 'POST',
    multipart: [{ name: 'field', value: 'v' }, { name: 'file', filePath }] });
  await upload(join(snapshot, 'data'));
  expect(calls[3].body).toMatchObject({ request: { multipart: [
    { name: 'field', value: 'v' }, { name: 'file', filename: 'data', base64: executed.data },
  ] } });
  writeFileSync(join(outside, 'file'), 'intact');
  symlinkSync(outside, join(workspace, 'link'));
  symlinkSync(savedTo, join(workspace, 'target'));
  for (const outputFile of ['../outside/file', join(outside, 'file'), 'link/sub/file', 'target', join(hub, 'new'), join(snapshot, 'new')])
    expect(await call('detent_http', { ...http, outputFile })).toHaveProperty('error');
  mkdirSync(join(workspace, '.git'));
  writeFileSync(join(workspace, '.git/config'), 'private');
  mkdirSync(join(workspace, 'empty'));
  mkdirSync(join(workspace, 'bad'));
  symlinkSync(savedTo, join(workspace, 'bad/link'));
  for (const bundleDir of ['link', outside, 'empty', '.git', 'bad'])
    expect(await call('detent_cli', { ...cli, bundleDir })).toHaveProperty('error');
  writeFileSync(join(workspace, 'oversize'), Buffer.alloc(4 * 1024 * 1024 + 1));
  for (const file of ['.git/config', 'link/file', 'target', 'oversize']) expect(await upload(file)).toHaveProperty('error');
  expect(calls).toHaveLength(4);
  reply.before = () => symlinkSync(outside, join(workspace, 'swap'));
  expect(await call('detent_http', { ...http, outputFile: 'swap/file', responseMode: 'text' })).toHaveProperty('error');
  expect(calls).toHaveLength(5);
  expect(readFileSync(join(outside, 'file'), 'utf8')).toBe('intact');
  expect(existsSync(join(outside, 'sub'))).toBe(false);
});

it('returns scrubbed client issues, hides server failures, respects aborts and validates dynamic configuration', async t => {
  const { call, calls, reply } = await nativeGateway(t);
  const args = { serviceId: 'svc', sql: 'select 1' };
  reply.status = 400;
  reply.value = { error: 'INVALID_REQUEST', issues: [{ path: 'request', message: sessionToken }] };
  expect(await call('detent_sql', args)).toEqual({ status: 400, error: 'INVALID_REQUEST',
    issues: [{ path: 'request', message: '[redacted]' }] });
  reply.value = 'invalid';
  expect(await call('detent_sql', args)).toEqual({ status: 400, error: 'REQUEST_REJECTED' });
  reply.status = 500;
  expect(await call('detent_sql', args)).toEqual({ error: 'GATEWAY_REQUEST_FAILED' });
  await expect(call('detent_sql', args, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
  for (const url of ['file:///tmp/path', 'http://user:pass@localhost', 'http://localhost?q=v', 'http://localhost#fragment', '']) {
    vi.stubEnv('DETENT_GATEWAY_URL', url);
    expect(await call('detent_sql', args)).toEqual({ error: 'GATEWAY_UNCONFIGURED' });
  }
  expect(calls).toHaveLength(3);
});

it('requires a verified gateway lock before changing native plan mode', async t => {
  const plan = { set: vi.fn() };
  const { call, reply } = await nativeGateway(t, plan, {});
  const error = { status: 'error', planMode: false };
  for (const value of [null, {}, { ok: true }, { ok: false, planMode: true }, { ok: true, planMode: false }]) {
    reply.value = value;
    expect(await call('enter_plan_mode', {})).toEqual(error);
  }
  reply.status = 403;
  reply.value = { ok: true, planMode: true };
  expect(await call('enter_plan_mode', {})).toEqual(error);
  reply.status = 501;
  expect(await call('enter_plan_mode', {})).toEqual(error);
  vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(Error('unavailable'));
  expect(await call('enter_plan_mode', {})).toEqual(error);
  vi.stubEnv('DETENT_GATEWAY_TOKEN', undefined);
  expect(await call('enter_plan_mode', {})).toEqual(error);
  vi.stubEnv('DETENT_GATEWAY_URL', undefined);
  vi.stubEnv('DETENT_GATEWAY_TOKEN', sessionToken);
  expect(await call('enter_plan_mode', {})).toEqual(error);
  expect(plan.set).not.toHaveBeenCalled();
  vi.stubEnv('DETENT_GATEWAY_TOKEN', undefined);
  expect(await call('enter_plan_mode', {})).toEqual({ status: 'ok', planMode: true });
  expect(plan.set).toHaveBeenCalledOnce();
});

it('normalizes Git API subpaths and splits inline query strings without decoding %2F', async t => {
  const { call, calls, reply } = await nativeGateway(t);
  for (const path of ['projects/42/hooks', ' projects/42/hooks ', '/projects/42/hooks', ' /projects/42/hooks ']) {
    await call('detent_git', { serviceId: 'svc', action: 'api_get', params: { path } });
    expect(calls.at(-1)?.body).toEqual({ request: { carrier: 'git', serviceId: 'svc', action: 'api_get', path: '/projects/42/hooks' } });
  }
  await call('detent_git', { serviceId: 'svc', action: 'api_get',
    params: { path: '/projects/group%2Fapp/pipelines?per_page=10&ref=main', query: { per_page: 5 } } });
  expect(calls.at(-1)?.body).toEqual({ request: {
    carrier: 'git', serviceId: 'svc', action: 'api_get', path: '/projects/group%2Fapp/pipelines',
    query: { per_page: '5', ref: 'main' },
  } });
  await call('detent_http', { serviceId: 'svc', method: 'GET', path: '/api/v1/query?query=order_api_info' });
  expect(calls.at(-1)?.body).toEqual({ request: {
    carrier: 'http', serviceId: 'svc', method: 'GET', path: '/api/v1/query',
    query: { query: 'order_api_info' },
  } });
  reply.value = { governance: { type: 'object', properties: { version: { const: 1 } } } };
  expect(await call('detent_services', { schema: 'governance' })).toEqual({
    schema: { type: 'object', properties: { version: { const: 1 } } },
  });
  expect(calls.at(-1)?.route).toBe('GET /v1/schema');
});

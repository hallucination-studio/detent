import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, readFileSync, realpathSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DeepSeekHarness } from '@deepseek-ai/dsh-sdk-client';
import { validateJsonSchemaValue, type ToolDefinition, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import { expect, it, vi, type TestContext } from 'vitest';
import { apply as gateway, DETENT_GATEWAY_TOOL_NAMES } from '../engineering/gateway.ts';
import { gatewayActionRequestSchema, gatewayCallMetaSchema, watchSpecSchema } from '../../executor/contracts.ts';
import { evidenceCommands, invokesDetentCli, Review } from '../engineering/completion.ts';
import { Experiences, tokenizeExperienceText } from '../engineering/learning.ts';
import { installProfile } from '../profile.ts';
import { isSafeSkillRelPath, stageHubSkills } from '../../executor/lab/skills.ts';

it('uses shell syntax to separate assertions from browsing, redirect bodies and arguments', () => {
  for (const command of ["cat <<'EOF'\nnpm test\nEOF", '(cd sub && git status)', 'git diff', '/bin/git "branch"',
    'grep test README', 'rg PASS out.log', "echo 'npm test; detent status'", 'mkdir sub && sleep 1', 'npm test && ('])
    expect(evidenceCommands(command), command).toEqual([]);
  for (const command of ['(cd sub && npm test)', 'diff expected actual', 'git diff --exit-code', 'git diff --check',
    "git diff '--quiet'", 'rg -q PASS out.log', 'grep --count PASS out.log', 'cat a | grep b',
    'if true; then { npm test; }; fi', 'for f in a; do diff a "$f"; done'])
    expect(evidenceCommands(command), command).not.toHaveLength(0);
  expect(invokesDetentCli(undefined)).toBe(true);
  expect(invokesDetentCli("cat <<'EOF'\ndetent status\nEOF")).toBe(false);
  expect(invokesDetentCli("echo 'detent status'")).toBe(false);
  expect(invokesDetentCli("(cd dir && '/bin/detent' status) | jq .")).toBe(true);
});

it('recognizes wrapped executables without treating lookups, option values or browsing as verification', () => {
  for (const command of ['env detent status D-1234ABCD', 'command -p detent http svc GET /',
    'env -i -u VAR KEY=VAL /bin/detent status', 'nice -n 5 nohup env -- KEY=VAL detent status',
    'time detent status', '/usr/bin/time -f "%e" detent status'])
    expect(invokesDetentCli(command), command).toBe(true);
  for (const command of ['command -v detent', 'env -u detent cat receipt.json', 'env PATH=detent git status',
    'nice -n 5 nohup echo detent', 'command -p git diff']) {
    expect(invokesDetentCli(command), command).toBe(false);
    expect(evidenceCommands(command), command).toEqual([]);
  }
  expect(evidenceCommands('env -i nice -n 1 git diff --check')).toHaveLength(1);
});

it('segments non-ASCII words beyond CJK', () => {
  expect(tokenizeExperienceText('Ошибка café Δοκιμή مشكلة')).toEqual(
    expect.arrayContaining(['ошибка', 'café', 'δοκιμή', 'مشكلة']));
});

it('retrieves CJK compounds without falling back to unrelated recent notes', () => {
  const root = mkdtempSync(join(tmpdir(), 'detent-cjk-'));
  try {
    const store = new Experiences(root);
    const basis = { session: 's', source: 'bash', callId: 'c', at: new Date().toISOString() };
    const fields = { scope: 'ops', discriminatingChecks: ['检查'], counterexamples: ['对照'] };
    store.record({ ...fields, id: 'download', title: '大文件下载超时与网关缓冲检查', pattern: '排查代理限制' }, basis);
    store.record({ ...fields, id: 'dns', title: '域名解析异常', pattern: '检查缓存' }, basis);
    store.record({ ...fields, id: 'connection', title: 'Ошибка соединения', pattern: 'таймаут' }, basis);
    expect(store.search('ошибка', () => true).map(n => n.id)).toEqual(['connection']);
    const query = '昨晚发版后大文件又下载不了了';
    expect(store.search(query, () => true).map(n => n.id)).toEqual(['download']);
    const text = store.context(Date.now(), query, { fallbackRecent: false });
    expect(text).toContain('大文件下载超时与网关缓冲检查');
    expect(text).not.toContain('域名解析异常');
    expect(tokenizeExperienceText('Order_API order_api')).toEqual(['order_api', 'order', 'api']);
    expect(tokenizeExperienceText('停采和发版账本')).toEqual(expect.arrayContaining(['停采', '发版', '账本']));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

it('ignores all pre-edit shell results, including failed reproductions and tool errors', () => {
  const review = new Review();
  for (const command of ['set -e', 'mkdir /tmp', 'node repro.js', 'git diff --quiet', 'grep test README']) {
    review.record('bash', { command }, { exitCode: 1 }, '');
    review.record('bash', { command }, {}, '', true);
  }
  review.record('bash', { command: 'npm test' }, { exitCode: 0 }, '');
  expect(review.next()).toBeUndefined();
});

it.each(['write', 'edit', 'apply_patch', 'str_replace_editor'])('requires a non-trivial success after %s', name => {
  const review = new Review();
  review.record(name, {}, {}, '');
  for (const command of ['ls', 'git show HEAD:tests/template.yaml'])
    review.record('bash', { command }, { exitCode: 0 }, '');
  review.record('bash', { command: 'node repro.js' }, { exitCode: 1 }, '');
  review.record('bash', { command: 'npm test' }, { exitCode: 0 }, '', true);
  review.record('bash', { command: 'npm test' }, {}, '');
  expect(review.next()).toContain('最后一次修改后尚未验证');

  review.record('bash', { command: 'node example.mjs' }, { exitCode: 0 }, '');
  expect(review.next()).toBeUndefined();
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
    expect(patch).not.toContain('DEEPSEEK_API_KEY');
    expect(patch).toMatch(/^- id: permission\n  disabled: true$/m);
    expect([...patch.matchAll(/- id: (colleague-[\w-]+)/g)].map(match => match[1])).toEqual([
      'colleague-soul', 'colleague-context', 'colleague-gateway', 'colleague-completion', 'colleague-learning',
    ]);
    await harness.start();
  } finally { await harness.close(); rmSync(home, { recursive: true, force: true }); }
});

it.each(['helm lint .', 'helm template demo .', 'ansible-playbook --syntax-check site.yml',
  'terraform validate', 'kubectl apply --dry-run=client -f service.yml'])('accepts successful verification with %s', command => {
  const review = new Review();
  review.record('write', {}, {}, '');
  review.record('bash', { command }, { exitCode: 0 }, '');
  expect(review.next()).toBeUndefined();
  review.record('edit', {}, {}, '');
  review.record('bash', { command: 'git show HEAD:tests/template.yaml' }, { exitCode: 0 }, '');
  expect(review.next()).toContain('修改');
});

it('ranks relevant shared experiences and stages nested hub skill files', () => {
  const root = mkdtempSync(join(tmpdir(), 'detent-exp-'));
  try {
    const personal = new Experiences(join(root, 'personal'));
    const teamWrite = new Experiences(join(root, 'team'));
    const at = new Date().toISOString();
    personal.record({
      id: 'dns-flap', title: 'DNS flap', pattern: 'Check CoreDNS reload', scope: 'net',
      discriminatingChecks: ['dig'], counterexamples: ['pod OOM'],
    }, { session: 's1', source: 'bash', callId: 'c1', at });
    teamWrite.record({
      id: 'helm-values', title: 'Helm values drift', pattern: 'Compare helm template against live', scope: 'deploy',
      discriminatingChecks: ['helm template'], counterexamples: ['chart missing'],
    }, { session: 's2', source: 'bash', callId: 'c2', at });
    const teamReadOnly = new Experiences(join(root, 'team'), { readOnly: true });
    expect(() => teamReadOnly.record({
      id: 'blocked', title: 'Blocked', pattern: 'no', scope: 'deploy',
      discriminatingChecks: ['x'], counterexamples: ['y'],
    }, { session: 's3', source: 'bash', callId: 'c3', at })).toThrow('READ_ONLY_STORE');
    const ctx = personal.context(Date.now(), 'helm template drift', { sharedStore: teamReadOnly, fallbackRecent: false });
    expect(ctx).toContain('helm-values');
    expect(ctx).toContain('"origin":"team"');
    expect(ctx).not.toContain('dns-flap');
    personal.record({
      id: 'cafe-note', title: 'Cafeteria menu', pattern: 'Check cafeteria hours', scope: 'net',
      discriminatingChecks: ['curl'], counterexamples: ['weekend'],
    }, { session: 's4', source: 'bash', callId: 'c4', at });
    expect(personal.context(Date.now(), 'café', { fallbackRecent: false })).not.toContain('cafe-note');

    const maskedPipeReview = new Review();
    maskedPipeReview.record('edit', {}, {}, '');
    maskedPipeReview.record('bash', { command: 'grep -F missing out.log | cat' }, { exitCode: 0 }, '');
    expect(maskedPipeReview.next()).toContain('尚未验证');

    const bashSubReview = new Review();
    bashSubReview.record('bash', { command: "bash -lc 'detent http svc POST /change | jq .outcome'" }, { exitCode: 0 }, 'executed');
    expect(bashSubReview.sawDetentCommand).toBe(true);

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

const sessionToken = 'gateway-test-session-7';
const proposalId = 'D-1234ABCD';

async function nativeGateway(t: TestContext) {
  const tools = new Map<string, ToolDefinition>();
  gateway({ tools: { register: (tool: ToolDefinition) => tools.set(tool.name, tool) } } as unknown as Parameters<typeof gateway>[0]);
  expect([...tools.keys()]).toEqual(DETENT_GATEWAY_TOOL_NAMES);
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
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('NO_LOOPBACK_PORT');
  vi.stubEnv('DETENT_GATEWAY_URL', 'http://127.0.0.1:' + address.port);
  vi.stubEnv('DETENT_GATEWAY_TOKEN', sessionToken);
  vi.stubEnv('DETENT_CONTEXT_FILE', undefined);
  async function call(name: string, args: object, signal = new AbortController().signal) {
    const tool = tools.get(name)!;
    expect(tool.host).toBe('independent');
    const result = await tool.execute(args, { signal } as ToolRunContext);
    expect(validateJsonSchemaValue(tool.output.schema, result)).toEqual([]);
    expect(tool.output.render(args, result as Parameters<typeof tool.output.render>[1])).toEqual([
      { type: 'text', text: JSON.stringify(result) },
    ]);
    return result;
  }
  return { call, calls, tools, reply };
}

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
  const watch = { kind: 'timer', targetId: '10' };
  const poll = { kind: 'http_poll', targetId: 'wait', path: '/value', serviceId: 'svc',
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
  expect(calls.map(c => c.route)).toEqual(['GET /v1/receipts', 'GET /v1/receipt/' + proposalId, 'POST /v1/cancel/' + proposalId,
    'POST /v1/watches', 'GET /v1/watches', 'DELETE /v1/watches/w-1']);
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

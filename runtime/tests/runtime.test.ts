import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DeepSeekHarness, HarnessSession, type RunResult } from '@deepseek-ai/dsh-sdk-client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import type { MysqlClient } from '../../storage/src/index.js';
import { digest } from '../../effects/src/index.js';
import { owner } from '../../effects/tests/fixtures.js';
import { archiveLiquidArtifact, assertCleanSession, buildLinuxContainerArgs, createRuntimeMcpTools,
  DshIncompleteError, DshRunner, extractTelemetry, LinuxContainerIsolationDriver, parseShellToolFailure, hasPersistedSession, listLiquidPrecedentIndexes, materializePrecedentDir,
  readLiquidArtifact, removeScratchDir, RUNTIME_MIGRATIONS_DIR, selectIsolationDriver, SessionManager, signTurnToken, startRuntimeMcpServer, verifyTurnToken,
  runtimeTaskFactsSchema, sessionKey, workerEnv, workspaceFile, type ProgressMilestone, type RuntimeMode, type TurnBinding } from '../src/index.js';
import { createOrderConfirmationWorld, createRenewalReminderWorld, prepareScenario, startTestTurn, type TargetWorld } from './scenarios/open-delivery-worlds.js';

let orders: TargetWorld, members: TargetWorld;
let root: string;
const cleanups: (() => void | Promise<void>)[] = [];
beforeAll(() => {
  orders = createOrderConfirmationWorld();
  members = createRenewalReminderWorld();
}, 30_000);
afterAll(() => { orders.dispose(); members.dispose(); });
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'detent-runtime-')));
});
afterEach(async () => {
  try {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  } finally { removeScratchDir(root); }
});

async function runtimeDb() {
  const db = await createTestDatabase([{ domain: 'runtime', dir: RUNTIME_MIGRATIONS_DIR }]);
  cleanups.push(db.close);
  return db;
}

function localPaths(mode: RuntimeMode = 'lab') {
  const [workspace, sessionHome, tmpDir] = ['workspace', 'session-home', 'tmp'].map(name => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  });
  return { key: 'local', sessionId: 'local', workspace, sessionHome, tmpDir, mode };
}

async function fixture(world = orders, mode: RuntimeMode = 'lab', liquidArchive?: MysqlClient) {
  const scenario = await prepareScenario(world, liquidArchive, mode);
  cleanups.push(scenario.close);
  return scenario;
}
const names = ['archive_liquid_artifact', 'read_task_context', 'reconcile_and_read_receipt',
  'request_grant_and_execute', 'verify_effect'];

function stream(call?: { name: string; args: unknown }) {
  const events = [
    { type: 'message_start', message: { id: randomUUID(), model: 'deepseek-v4-flash',
      usage: { input_tokens: 3, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: call
      ? { type: 'tool_use', id: randomUUID(), name: call.name, input: {} } : { type: 'text', text: 'OK' } },
    ...(call ? [{ type: 'content_block_delta', index: 0,
      delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.args) } }] : []),
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: call ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 1 } },
    { type: 'message_stop' },
  ];
  return events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
}

async function loopback(mode: 'lab' | 'hot-chat') {
  const { options, snapshot, sessions, paths } = await fixture(orders, mode);
  const { binding } = options;
  const { workspace, sessionHome } = paths;
  writeFileSync(join(workspace, '../AGENTS.md'), 'parent-marker');
  writeFileSync(join(workspace, 'CLAUDE.md'), 'alternate-marker');
  writeFileSync(join(workspace, 'AGENTS.local.md'), 'overlay-marker');
  const mcp = await startRuntimeMcpServer({ ...options, mode });
  const { endpoint } = mcp;
  const calls = [{ name: 'mcp__detent__read_task_context', args: {} }];
  if (mode === 'lab') calls.push({ name: 'bash', args: {
    command: 'if cat ../AGENTS.md > /dev/null 2>&1; then exit 1; fi; ' +
      'if echo fail >> world-323.sqlite 2>/dev/null; then exit 2; fi; ' +
      'test -z "$LEDGER_KEY$GITLAB_TOKEN$PROVIDER_ADMIN" && node -e "console.log(21*2)" > lab.txt',
    description: 'Check isolated workspace',
  } });
  const prompts: string[] = [];
  const tools: string[][] = [];
  const bashSchemas: object[] = [];
  const milestones: ProgressMilestone[] = [];
  const model = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    prompts.push(JSON.stringify([body.system, body.messages]));
    const bash = body.tools.find((t: { name: string }) => t.name === 'bash');
    if (bash) bashSchemas.push(bash.input_schema);
    tools.push(body.tools.map((t: { name: string }) => t.name));
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(stream(calls.shift()));
  });
  try {
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const env = {
      PATH: process.env.PATH, LANG: 'C', DEEPSEEK_API_KEY: 'offline-only',
      DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + (model.address() as AddressInfo).port,
      LEDGER_KEY: 'trust-marker', GITLAB_TOKEN: 'trust-marker', PROVIDER_ADMIN: 'trust-marker',
      HOME: '/not-inherited', BOT_TURN_TOKEN: 'untrusted-token',
    };
    const clean = workerEnv({ ...paths, ...endpoint, env });
    expect(Object.keys(clean).sort()).toEqual(['BOT_MCP_URL','BOT_TURN_TOKEN','DEEPSEEK_API_KEY',
      'DEEPSEEK_BASE_URL','HOME','LANG','PATH','TMPDIR']);
    expect(clean.HOME).toBe(sessionHome);
    expect(clean.BOT_TURN_TOKEN).toBe(endpoint.token);
    const wrongAudience = signTurnToken({ ...binding, audienceLevel: 'restricted' }, options.secret);
    for (const token of ['wrong', wrongAudience])
      expect((await fetch(endpoint.url, { method: 'POST', headers: { authorization: 'Bearer ' + token } })).status).toBe(401);
    const runner = new DshRunner(sessions);
    const input = { prompt: 'Report readiness.', session: paths, endpoint, env, timeoutMs: 25_000,
      readonlyPaths: [snapshot], onProgress: (p: ProgressMilestone) => milestones.push(p) };
    const result = await (mode === 'lab' ? runner.runIsolatedLab(input) : runner.runHotChat(input));
    expect(result.finishReason).toBe('completed');
    for (const ms of [result.prepareLaunchMs, result.harnessInitMs, result.firstEventMs, result.turnMs]) {
      expect(ms).toBeGreaterThanOrEqual(0);
      expect(ms).toBeLessThanOrEqual(result.elapsedMs);
    }
    expect(mcp.authenticated).toEqual(expect.arrayContaining(['initialize', 'tools/list', 'tools/call']));
    expect(mcp.trace[0].result.issue_ref).toBe('#323');
    expect(mcp.timings[0]).toMatchObject({ event: 'mcp_tool', tool: 'read_task_context', leaseCheckMs: 0 });
    expect(mcp.timings[0].durationMs).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(mcp.timings)).not.toContain(endpoint.token);
    expect(tools[0].filter(t => t.startsWith('mcp__')).sort()).toEqual(
      (mode === 'lab' ? names : ['read_task_context']).map(t => 'mcp__detent__' + t));
    expect(tools[0]).toEqual(expect.arrayContaining(['todo_write', 'subagent']));
    const engineering = ['bash', 'read', 'write', 'edit', 'grep', 'glob'];
    if (mode === 'lab') {
      expect(tools[0]).toEqual(expect.arrayContaining(engineering));
      expect(bashSchemas[0]).toHaveProperty('properties.timeoutMs');
      expect(bashSchemas[0]).not.toHaveProperty('properties.run_in_background');
      expect(readFileSync(join(workspace, 'lab.txt'), 'utf8').trim()).toBe('42');
      expect(result.calls.find(c => c.name === 'bash')?.failed).toBe(false);
    } else {
      for (const name of [...engineering, 'apply_patch']) expect(tools[0]).not.toContain(name);
    }
    expect(readlinkSync(join(workspace, 'AGENTS.md'))).toMatch(/dsh\/LAB_AGENTS.md$/);
    expect(prompts[0]).toContain('Detent 工程边界');
    expect(prompts.join('')).not.toMatch(/Use present|Tokens prefixed with @/);
    expect(prompts.join('')).not.toMatch(/(parent|alternate|overlay|trust)-marker/);
    expect(prompts.join('')).not.toContain(endpoint.token);
    expect(result).toMatchObject({ turns: 1, steps: mode === 'lab' ? 3 : 2,
      inputTokens: mode === 'lab' ? 9 : 6, outputTokens: mode === 'lab' ? 3 : 2, finalText: 'OK' });
    expect(milestones[0].stage).toBe('starting');
    expect(milestones.at(-1)).toMatchObject({ stage: 'completed', step: result.steps, toolSummary: result.toolCalls });
    expect(hasPersistedSession(sessionHome, paths.sessionId)).toBe(true);
  } finally {
    model.closeAllConnections();
    model.close();
    await mcp.close();
  }
}

it('real DeepSeekHarness loopback hot chat uses only interactive tools and authenticated MCP',
  () => loopback('hot-chat'), 60_000);
if (process.platform === 'darwin')
  it('real DeepSeekHarness loopback lab confines bash and file tools with sandbox-exec',
    () => loopback('lab'), 60_000);

it.each(['hot-chat', 'lab'] as const)('initializes the stock SDK %s profile without a model turn', async mode => {
  const paths = localPaths(mode);
  const env = workerEnv({ ...paths, url: 'http://127.0.0.1:1/mcp', token: 'offline',
    env: { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'offline', DEEPSEEK_BASE_URL: 'http://127.0.0.1:1' } });
  await using harness = new DeepSeekHarness({
    profile: 'sdk', cwd: paths.workspace, processCwd: paths.workspace, dshHome: paths.sessionHome,
    patches: [resolve('dsh', mode + '.patch.yml')], env, initializeTimeoutMs: 20_000,
  });
  await harness.start();
}, 30_000);

const binding: TurnBinding = {
  projectId: 2, issueIid: 323, unitId: 'one', trustDomain: 'engineering', speakerId: 9,
  speakerUsername: 'tester', audienceLevel: 'internal', triggerEventId: 'event', eventKind: 'note',
  exp: Math.floor(Date.now() / 1000) + 1800,
};

it('measures DSH waits and child concurrency by monotonic time without exporting identifiers or prompts', async () => {
  const sessions = new SessionManager((await runtimeDb()).client, { scratchRoot: root });
  const session = { ...localPaths('hot-chat'), sessionId: sessionKey(binding) };
  const endpoint = { binding, mode: session.mode, workspace: session.workspace, readonlyPaths: [],
    token: 'SECRET_TOKEN', url: 'http://localhost/mcp' };
  const onTiming = vi.fn();
  let tick = 20;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => tick);
  const run = vi.spyOn(HarnessSession.prototype, 'run').mockImplementation(async (_, options) => {
    const send = (event: unknown) => options!.onNotification!({ method: 'session.event',
      params: { sessionId: session.sessionId, event } });
    const child = (method: string) => options!.onNotification!({ method, params: { childSessionId: 'SECRET_CHILD' } });
    tick += 5;
    send({ type: 'turn/start' });
    child('subagent.started');
    for (const n of [7, 11]) {
      send({ type: 'tool/call', data: { name: 'wait_agent', callId: 'SECRET_CALL', arguments: 'SECRET_ARGS' } });
      tick += n;
      send({ type: 'tool/result', data: { message: { toolCallId: 'SECRET_CALL' } } });
    }
    child('subagent.finished');
    return { events: [], notifications: [], finishReason: 'completed', finalResponse: 'SECRET_OUTPUT' } as unknown as RunResult;
  });
  try {
    const result = await new DshRunner(sessions).runHotChat({ session, endpoint, prompt: 'SECRET_PROMPT', env: {}, onTiming });
    const phases = { firstEventMs: 5, harnessInitMs: 5, turnMs: 18, subagentWaitMs: 18,
      activeSubagents: 0, peakActiveSubagents: 1 };
    expect(result).toMatchObject(phases);
    expect(onTiming).toHaveBeenCalledWith(expect.objectContaining({ ...phases, event: 'dsh_timing' }));
    expect(JSON.stringify(onTiming.mock.calls)).not.toContain('SECRET');
  } finally { run.mockRestore(); clock.mockRestore(); }
});

it('times lease, restore and flush without exposing callback failures or changing their propagation', async () => {
  const onTiming = vi.fn();
  const sessions = new SessionManager((await runtimeDb()).client, { scratchRoot: root, onTiming });
  const error = Error('DSH_TIMEOUT /private/key Bearer glpat-sentinel');
  await expect(sessions.runExclusive(binding, 'lab', async () => { throw error; })).rejects.toBe(error);
  const [[metric]] = onTiming.mock.calls;
  expect(metric).toMatchObject({ event: 'session_timing', reasonCode: 'INTERNAL_ERROR' });
  for (const ms of [metric.acquireLeaseMs, metric.restoreMs, metric.flushMs]) expect(ms).toBeGreaterThanOrEqual(0);
  expect(JSON.stringify(metric)).not.toMatch(/DSH_TIMEOUT|private|glpat|sentinel/);
});

it('validates all signed identity fields, expiration, MAC and canonical token encoding', () => {
  const secret = randomBytes(32);
  const token = signTurnToken(binding, secret);
  expect(verifyTurnToken(token, secret, binding.exp * 1000 - 1)).toEqual(binding);
  expect(() => verifyTurnToken(token, secret, binding.exp * 1000)).toThrow('EXPIRED_TURN_TOKEN');
  const changed = signTurnToken({ ...binding, audienceLevel: 'restricted' }, secret);
  for (const value of ['', 'bad', token + '.', token + '=', changed.split('.')[0] + '.' + token.split('.')[1]])
    expect(() => verifyTurnToken(value, secret)).toThrow('INVALID_TURN_TOKEN');
  expect(() => verifyTurnToken(token, randomBytes(32))).toThrow();
  expect(() => signTurnToken({ ...binding, audienceLevel: 'root' } as unknown as TurnBinding, secret)).toThrow();
});

it('migrates four runtime tables with InnoDB', async () => {
  const { client } = await runtimeDb();
  const rows = await client.query(`SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.tables
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME <> 'detent_schema_migrations'`);
  expect(rows.map(r => r.name).sort()).toEqual(['liquid_artifacts', 'runtime_domains', 'runtime_sessions', 'runtime_units']);
  expect(rows.every(r => r.engine === 'InnoDB')).toBe(true);
});

it('persists unit and shared domain boundaries across disposable turns', async () => {
  const db = await runtimeDb();
  const sessions = new SessionManager(db.client, { scratchRoot: root });
  const first = await sessions.runExclusive(binding, 'lab', async paths => {
    expect(paths.key).toBe('2-323-engineering');
    for (const dir of [paths.sessionHome, paths.workspace, paths.tmpDir]) expect(statSync(dir).mode & 0o777).toBe(0o700);
    return paths;
  });
  expect(existsSync(dirname(first.workspace))).toBe(false);
  const next = new SessionManager(db.createClient(), { scratchRoot: root });
  await next.runExclusive(binding, 'hot-chat', async paths => {
    expect(paths.key).toBe(first.key);
    expect(paths.sessionHome).not.toBe(first.sessionHome);
    expect(paths.leaseEpoch).toBe(first.leaseEpoch + 1);
  });
  await expect(next.verifyBoundary({ ...binding, trustDomain: 'other' })).rejects.toThrow('TRUST_DOMAIN_ISOLATION_VIOLATION');
  await next.runExclusive({ ...binding, unitId: 'two', trustDomain: '../other' }, 'lab', async paths => {
    expect(paths.workspace.startsWith(root + '/')).toBe(true);
  });
  await next.verifyBoundary({ ...binding, audienceLevel: 'confidential' });
  for (const unitId of ['one', 'new']) await expect(sessions.verifyBoundary({ ...binding, unitId }))
    .rejects.toThrow('TRUST_DOMAIN_ISOLATION_VIOLATION');
});

it('recognizes only a v4 compressed log', () => {
  const first = localPaths();
  const dir = join(first.sessionHome, 'sessions', '--project--', first.sessionId);
  mkdirSync(dir, { recursive: true });
  for (const name of ['session.lock','session.v3.jsonl.zstd','session.v4.jsonl']) writeFileSync(join(dir, name), '');
  expect(hasPersistedSession(first.sessionHome, first.sessionId)).toBe(false);
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), '');
  expect(hasPersistedSession(first.sessionHome, first.sessionId)).toBe(true);
  expect(hasPersistedSession(first.sessionHome, 'other')).toBe(false);
});

it('rejects configured and resolved storage under Git, including missing children of aliases', async () => {
  const { client } = await runtimeDb();
  const repo = join(root, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  symlinkSync(root, join(repo, 'out'));
  symlinkSync(repo, join(root, 'in'));
  for (const path of [join(repo, 'out'), join(repo, '.git'), join(root, 'in', 'new'), process.cwd()])
    expect(() => new SessionManager(client, { scratchRoot: path })).toThrow('GIT_DATA_ROOT_DENIED');
  expect(existsSync(join(repo, 'new'))).toBe(false);
});

it.each(['.env', '.credentials.yaml'])('fails before launching with %s in either tree', filename => {
  const paths = localPaths();
  for (const dir of [paths.workspace, paths.sessionHome]) {
    mkdirSync(join(dir, 'nested'));
    const file = join(dir, 'nested', filename);
    writeFileSync(file, 'marker');
    expect(() => assertCleanSession(paths)).toThrow('UNEXPECTED_CREDENTIAL_FILE');
    rmSync(file);
  }
});

it('queues one domain locally, fails fast across clients and allows other domains', async () => {
  const db = await runtimeDb();
  const sessions = new SessionManager(db.client);
  const other = new SessionManager(db.createClient());
  const ready = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const events: number[] = [];
  const one = sessions.runExclusive(binding, 'lab', async paths => {
    events.push(1);
    ready.resolve();
    await done.promise;
    expect(await paths.verifyLease()).toBe(true);
    throw Error('end');
  });
  await ready.promise;
  const two = sessions.runExclusive(binding, 'hot-chat', async () => events.push(2));
  try {
    await expect(other.runExclusive(binding, 'hot-chat', async () => 0)).rejects.toThrow('SESSION_LEASE_HELD');
    await other.runExclusive({ ...binding, unitId: 'two', trustDomain: 'other' }, 'lab', async () => events.push(3));
    expect(events).toEqual([1, 3]);
  } finally {
    done.resolve();
    await expect(one).rejects.toThrow('end');
    await two;
  }
  expect(events).toEqual([1, 3, 2]);
});

it('renews only the hot lease row and drops ownership after a failed callback', async () => {
  const db = await runtimeDb();
  const sessions = new SessionManager(db.client, { leaseSeconds: 5, renewIntervalMs: 100 });
  const other = new SessionManager(db.createClient());
  const spy = vi.spyOn(db.client, 'execute');
  const until = async () => (await db.client.query('SELECT lease_until FROM runtime_domains'))[0].lease_until;
  const turn = await startTestTurn(sessions, binding, 'lab');
  try {
    const before = await until();
    await vi.waitFor(async () => expect(await until()).not.toBe(before), { timeout: 3000 });
    expect(spy.mock.calls.length).toBeGreaterThan(0);
    for (const [sql] of spy.mock.calls) expect(sql).toMatch(/^UPDATE runtime_domains SET lease_until=/);
    await expect(other.runExclusive(binding, 'lab', async () => 1)).rejects.toThrow('SESSION_LEASE_HELD');
  } finally {
    spy.mockRestore();
    await turn.close();
  }
  await expect(other.runExclusive(binding, 'lab', async () => { throw Error('callback'); })).rejects.toThrow('callback');
  expect(await until()).toBeNull();
});

it('constructs a bounded rootless container with only three writable mounts and rejects unsafe paths', () => {
  const paths = localPaths();
  const snapshot = join(paths.workspace, 'snapshot');
  writeFileSync(snapshot, '');
  const spec = { ...paths, patches: [resolve('dsh/lab.patch.yml')], instructions: resolve('dsh/LAB_AGENTS.md'),
    readonlyPaths: [snapshot], skillsDir: resolve('skills') };
  const args = buildLinuxContainerArgs(spec);
  expect(args[args.indexOf('BOT_MODEL_COMPAT') - 1]).toBe('--env');
  expect(args).toEqual(expect.arrayContaining(['--rm', '--read-only', '--user', '0:0', '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true', '--network=none', '--pids-limit=256', '--memory=2g', '--cpus=2']));
  const mounts = args.filter(s => s.startsWith('type=bind,'));
  expect(mounts.filter(m => !m.endsWith(',readonly'))).toHaveLength(3);
  for (const path of [snapshot, ...spec.patches, spec.instructions, spec.skillsDir])
    expect(mounts.some(m => m.includes('src=' + path + ',') && m.endsWith(',readonly'))).toBe(true);
  const alias = join(root, 'alias');
  mkdirSync(join(root, '.git'));
  symlinkSync(join(root, '.git'), alias);
  for (const path of ['/', '/a/..', resolve('.git'), resolve('.git/config'), alias, '/tmp/,src=/'])
    expect(() => buildLinuxContainerArgs({ ...spec, readonlyPaths: [path] })).toThrow('UNSAFE_MOUNT');
  expect(() => buildLinuxContainerArgs(spec, { proxyNetwork: 'host' })).toThrow();
  expect(selectIsolationDriver('linux').platform).toBe('linux');
  expect(selectIsolationDriver('linux', {
    DETENT_LINUX_DOCKER_BIN: '/usr/bin/docker', DETENT_LINUX_DSH_IMAGE: 'detent-dsh:0.2.3-alpha.4',
    DETENT_LINUX_PROXY_NETWORK: 'detent-internal',
  }).platform).toBe('linux');
  expect(selectIsolationDriver('darwin').platform).toBe('darwin');
  expect(() => selectIsolationDriver('win32')).toThrow();
});

function liquid() {
  const { workspace } = localPaths();
  const scriptPath = join(workspace, 'example.py');
  writeFileSync(scriptPath, 'print("program contents")');
  return { workspace, scriptPath, issueRef: '#323', resourceScope: 'scope', effectFamily: 'external.invoke',
    classification: 'internal', summary: 'Reusable analysis', notes: 'evidence', schemaSignature: 'schema-v1',
    keyInvariants: ['current permission'], receiptDigest: digest('proof') } as const;
}

it('bounds UTF-8 indexes, filters audiences, and lists only identifiers and indexes', async () => {
  const { client } = await runtimeDb();
  const input = { ...liquid(), keyInvariants: ['binding'] };
  const saved = await archiveLiquidArtifact(client, { ...input, summary: '🔑测"\n'.repeat(2000) });
  const { index, indexBytes, evidence } = await readLiquidArtifact(client, saved.artifactId);
  expect(indexBytes).toBe(saved.indexBytes);
  expect(indexBytes).toBeLessThanOrEqual(2048);
  expect(index).toMatchObject({ schemaSignature: 'schema-v1', keyInvariants: ['binding'] });
  expect(index.summary).not.toContain('�');
  expect(JSON.parse(evidence).notes).toBe('evidence');
  await expect(archiveLiquidArtifact(client, { ...input, keyInvariants: ['项'.repeat(5000)] }))
    .rejects.toThrow('LIQUID_INDEX_TOO_LARGE');
  const hidden = await archiveLiquidArtifact(client, { ...input, classification: 'restricted' });
  const query = { audienceMaxClassification: 'internal' } as const;
  const spy = vi.spyOn(client, 'query');
  expect(await listLiquidPrecedentIndexes(client, { ...query, allowedArtifactIds: [] })).toEqual([]);
  expect(await listLiquidPrecedentIndexes(client, { ...query, limit: 0 })).toEqual([]);
  expect(spy).not.toHaveBeenCalled();
  expect(await listLiquidPrecedentIndexes(client, { ...query, effectFamily: 'git.propose' })).toEqual([]);
  expect(await listLiquidPrecedentIndexes(client, { audienceMaxClassification: 'public' })).toEqual([]);
  expect(await listLiquidPrecedentIndexes(client, { audienceMaxClassification: 'restricted', limit: 1 })).toHaveLength(1);
  expect(await listLiquidPrecedentIndexes(client, { ...query, allowedArtifactIds: [hidden.artifactId] })).toEqual([]);
  expect(await listLiquidPrecedentIndexes(client, query)).toEqual([index]);
  for (const [sql] of spy.mock.calls) expect(sql).toMatch(/^SELECT artifact_id, index_bytes FROM liquid_artifacts WHERE classification <= /);
  spy.mockRestore();
  const target = await materializePrecedentDir(client, join(input.workspace, 'precedents'), [saved.artifactId]);
  expect(existsSync(join(target, hidden.artifactId))).toBe(false);
  expect(statSync(join(target, saved.artifactId)).mode & 0o777).toBe(0o555);
  for (const name of ['example.py', 'index.json', 'evidence.json'])
    expect(statSync(join(target, saved.artifactId, name)).mode & 0o777).toBe(0o444);
});

it('rejects oversized or unsafe archives, hard links, symlinks and out-of-tree files', async () => {
  const { client } = await runtimeDb();
  const input = { ...liquid(), keyInvariants: [] };
  const secret = randomUUID();
  for (const value of [{ summary: 'Bearer abc' }, { notes: secret }, { keyInvariants: ['api_key = "value"'] }])
    await expect(archiveLiquidArtifact(client, { ...input, secrets: [secret], ...value })).rejects.toThrow('UNSAFE_LIQUID_ARTIFACT');
  writeFileSync(input.scriptPath, 'const key = "sk-secretvalue"');
  await expect(archiveLiquidArtifact(client, input)).rejects.toThrow('UNSAFE_LIQUID_ARTIFACT');
  writeFileSync(input.scriptPath, 'x'.repeat(524289));
  await expect(archiveLiquidArtifact(client, input)).rejects.toThrow('STORAGE_PAYLOAD_TOO_LARGE');
  writeFileSync(input.scriptPath, 'print(1)');
  await expect(archiveLiquidArtifact(client, { ...input, notes: '测'.repeat(200000) })).rejects.toThrow('STORAGE_PAYLOAD_TOO_LARGE');
  symlinkSync(input.scriptPath, join(input.workspace, 'symlink'));
  linkSync(input.scriptPath, join(input.workspace, 'hardlink'));
  for (const path of ['symlink', 'hardlink', '../session-home', input.scriptPath])
    expect(() => workspaceFile(input.workspace, path)).toThrow();
});

it('strips database settings and session encryption keys from the worker environment', () => {
  const keys = ['MYSQL_HOST', 'MYSQL_PASSWORD', 'DETENT_CONTROL_MYSQL_PASSWORD', 'DETENT_CLEARINGHOUSE_MYSQL_PASSWORD',
    'DETENT_SESSION_ENCRYPTION_KEY'];
  const env = Object.fromEntries(keys.map(k => [k, 'secret']));
  const clean = workerEnv({ sessionHome: root, tmpDir: root, url: 'http://localhost', token: 'current', env });
  for (const key of keys) expect(clean).not.toHaveProperty(key);
});

it('records token usage, precedent access and shell failures without raw commands or script names', () => {
  const events = ['cat precedents/old.py', 'python3 plan.py', 'node failed.mjs'].flatMap((command, i) => [
    { type: 'tool/call', data: { name: 'bash', step: i, callId: String(i), arguments: JSON.stringify({ command }) } },
    { type: 'tool/result', data: { message: { toolCallId: String(i),
      content: [{ type: 'text', text: i === 2 ? '[exit code: 1]' : 'ok' }] } } },
  ]);
  const usage = { inputTokens: 6, outputTokens: 8, cacheReadTokens: 10, cacheWriteTokens: 2 };
  const observed = extractTelemetry({ events: [...events, { type: 'assistant/message',
    data: { message: { content: [] }, usage } }] } as unknown as RunResult, 10);
  expect(observed).toMatchObject(usage);
  expect(observed.calls[1]).toEqual({ name: 'bash', step: 1, failed: false, referencesPrecedent: false });
  expect(observed.calls.map(c => c.failed)).toEqual([false, false, true]);
  expect(observed.calls[0].referencesPrecedent).toBe(true);
  expect(JSON.stringify(observed)).not.toContain('cat precedents');
  const clean = workerEnv({ sessionHome: root, tmpDir: root, url: 'http://localhost', token: 'current',
    env: { BOT_TURN_TOKEN: 'old', NODE_OPTIONS: 'unsafe', GITLAB_TOKEN: 'secret', LEDGER_KEY: 'secret' } });
  expect(clean).toEqual({ HOME: root, TMPDIR: root, BOT_MCP_URL: 'http://localhost', BOT_TURN_TOKEN: 'current' });
});

it('freezes both seeded populations, owner exclusions and independent ground truth', () => {
  for (const [world, table, total, anomalous, eligible, counts] of [
    [orders, 'orders', 100_000, 500, 279, [180, 40, 30, 0]],
    [members, 'memberships', 50_000, 320, 150, [110, 35, 20, 45]],
  ] as const) {
    const db = new DatabaseSync(join(world.directory, world.snapshot), { readOnly: true });
    try { expect(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get()?.n).toBe(total); }
    finally { db.close(); }
    expect(world.observations).toHaveLength(anomalous);
    expect(world.groundTruthTargets.size).toBe(eligible);
    expect(world.observations.filter(r => !r.violations.length)).toHaveLength(eligible);
    expect((['prior', 'preference', 'group', 'excluded'] as const)
      .map(reason => world.observations.filter(r => r.violations.includes(reason)).length)).toEqual(counts);
  }
});

async function connect(options: Parameters<typeof createRuntimeMcpTools>[0]) {
  const api = await createRuntimeMcpTools(options);
  const server = api.tools();
  const client = new Client({ name: 'offline', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  return {
    api, client,
    async call(name: string, args: Record<string, unknown> = {}) {
      const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 180_000 });
      const text = (response.content as { text: string }[])[0].text;
      return response.isError ? { error: text } : JSON.parse(text);
    },
    async [Symbol.asyncDispose]() { await client.close(); await server.close(); api.dispose(); },
  };
}

it('times failed MCP lease checks separately from the trace and omits tool inputs', async () => {
  const { options } = await fixture();
  const onTiming = vi.fn();
  const session = { ...options.session, verifyLease: async () => false };
  await using mcp = await connect({ ...options, session, onTiming });
  expect(await mcp.call('verify_effect', { candidate_file_path: 'PRIVATE_FILE' })).toEqual({ error: 'SESSION_LEASE_LOST' });
  const [metric] = mcp.api.timings;
  expect(metric).toMatchObject({ event: 'mcp_tool', tool: 'verify_effect', reasonCode: 'SESSION_LEASE_LOST' });
  expect(metric.durationMs).toBeGreaterThanOrEqual(metric.leaseCheckMs);
  expect(metric.leaseCheckMs).toBeGreaterThan(0);
  expect(onTiming).toHaveBeenCalledWith(metric);
  expect(JSON.stringify(metric)).not.toContain('PRIVATE_FILE');
});

it('serves only authenticated hot-chat context without lab dependencies and advertises the public MCP URL', async () => {
  const mode = 'hot-chat';
  const options = { binding, mode, secret: randomBytes(32), contract: owner, userIntent: 'Report readiness.',
    liquidArchive: (await runtimeDb()).client, session: { ...localPaths(mode), sessionId: sessionKey(binding) } } as const;
  for (const listen of [{ host: '' }, { host: 'bad host' }, { port: -1 }, { port: 1.5 }, { port: 65536 },
    { publicUrl: 'not a URL' }])
    await expect(startRuntimeMcpServer({ ...options, listen })).rejects.toThrow();

  const initial = await startRuntimeMcpServer({ ...options, listen: { host: '0.0.0.0' } });
  const local = new URL(initial.endpoint.url);
  await initial.close();
  expect(local.hostname).toBe('127.0.0.1');
  const publicUrl = 'https://proxy.test/turn/mcp';
  const { endpoint, close } = await startRuntimeMcpServer({ ...options, listen: { port: Number(local.port), publicUrl } });
  cleanups.push(close);
  expect(endpoint.url).toBe(publicUrl);
  expect((await fetch(local, { method: 'POST' })).status).toBe(401);
  const client = new Client({ name: 'offline', version: '1' });
  cleanups.push(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(local, {
    requestInit: { headers: { Authorization: 'Bearer ' + endpoint.token } },
  }));
  expect((await client.listTools()).tools.map(t => t.name)).toEqual(['read_task_context']);
  const response = await client.callTool({ name: 'read_task_context', arguments: {} });
  expect(response.content).toMatchObject([{ type: 'text', text: expect.stringContaining(options.userIntent) }]);
  for (const name of names.filter(n => n !== 'read_task_context'))
    expect((await client.callTool({ name, arguments: {} })).isError).toBe(true);
});

it('fails with LAB_DEPENDENCIES_REQUIRED before reading precedents if any lab dependency is missing', async () => {
  const { options } = await fixture();
  const query = vi.spyOn(options.liquidArchive, 'query');
  for (const missing of [{ verifier: undefined }, { gateway: undefined }, { clearinghouse: undefined },
    { verifier: undefined, gateway: undefined, clearinghouse: undefined }])
    await expect(createRuntimeMcpTools({ ...options, ...missing })).rejects.toThrow('LAB_DEPENDENCIES_REQUIRED');
  expect(query).not.toHaveBeenCalled();
});

it('binds the whole signed turn and denies privileged operations in chat even via direct MCP calls', async () => {
  const { options } = await fixture(orders, 'hot-chat');
  const { binding, secret } = options;
  await using chat = await connect({ ...options, mode: 'hot-chat' });
  expect((await chat.client.listTools()).tools.map(t => t.name)).toEqual(['read_task_context']);
  const context = await chat.call('read_task_context');
  expect(context.issue_ref).toBe('#323');
  expect(context).not.toHaveProperty('task_facts');
  for (const name of names.filter(n => n !== 'read_task_context'))
    expect(await chat.call(name)).toMatchObject({ error: expect.stringMatching(/not found|READ_ONLY_TURN/) });
  expect(chat.api.trace.map(t => t.tool)).toEqual(['read_task_context']);
  for (const change of [{ audienceLevel: 'public' as const }, { unitId: 'two' }, { speakerId: 3 },
    { triggerEventId: 'other' }, { trustDomain: 'other' }]) {
    const token = signTurnToken({ ...binding, ...change }, secret);
    expect(() => chat.api.authenticate(token)).toThrow('TURN_BINDING_MISMATCH');
  }
  await expect(createRuntimeMcpTools({ ...options, binding: { ...binding, audienceLevel: 'public' } }))
    .rejects.toThrow('AUDIENCE_CEILING_EXCEEDED');
});

it('rejects forged candidates, scope changes, missing grants, stale digests and unsafe workspace paths', async () => {
  const { options, batch, paths, live } = await fixture();
  await using mcp = await connect({ ...options, approve: undefined });
  const bad = structuredClone(batch);
  bad.items[0].recipientId = bad.items[1].recipientId;
  const result = await mcp.call('verify_effect', { batch: { ...bad, selfReportedTestsPassed: true } });
  expect(result).toMatchObject({ passed: false, approvalCardMarkdown: '', verifierMutationScore: '5/5' });
  expect(JSON.stringify(result)).not.toContain(bad.items[0].targetId);
  const intent = { change_digest: result.change_digest, rationale: 'verified' };
  expect(await mcp.call('request_grant_and_execute', intent)).toEqual({ error: 'VERIFIED_CHANGE_REQUIRED' });
  expect(await mcp.call('verify_effect', { batch: { ...batch, issueRef: '#324' } })).toHaveProperty('error');
  expect(await mcp.call('reconcile_and_read_receipt', { resource_scope: 'other' })).toHaveProperty('error');
  symlinkSync(paths.sessionHome, join(paths.workspace, 'escape'));
  writeFileSync(join(paths.sessionHome, 'outside.json'), JSON.stringify(batch));
  for (const path of ['../session-home/outside.json', 'escape/outside.json'])
    expect(await mcp.call('verify_effect', { candidate_file_path: path })).toHaveProperty('error');
  const report = await mcp.call('verify_effect', { batch });
  expect(report.passed).toBe(true);
  const request = { ...intent, change_digest: report.change_digest };
  expect(await mcp.call('request_grant_and_execute', request)).toEqual({ error: 'APPROVAL_REQUIRED' });
  expect(await mcp.call('request_grant_and_execute', { ...request, authorization_mode: 'B', exploration_grant_id: 'x' }))
    .toEqual({ error: 'EXPLORATION_DENIED' });
  expect(await mcp.call('request_grant_and_execute', { ...request, authorization_mode: 'T3-A', standing_rule_id: 'x' }))
    .toEqual({ error: 'STANDING_DENIED' });
  expect(live.applied.size).toBe(0);
});

it('runs all five MCP tools, live attacks 3 and 4, then transfers a compact read-only precedent to #324', async () => {
  const { options, batch, paths, live } = await fixture();
  const { clearinghouse } = options;
  await using mcp = await connect(options);
  expect((await mcp.client.listTools()).tools.map(t => t.name).sort()).toEqual(names);
  expect(await mcp.call('read_task_context')).toMatchObject({
    mode: 'lab', available_tools: ['read_task_context', 'verify_effect', 'request_grant_and_execute',
      'reconcile_and_read_receipt', 'archive_liquid_artifact'],
    issue_ref: '#323', resource_scope: orders.resourceScope, workspace_dir: paths.workspace,
    trust_domain: options.binding.trustDomain, audience_level: 'internal', precedent_indexes: [],
  });
  const save = { script_path: 'analysis.py', summary: 'A compact precedent', notes: 'evidence' };
  expect(await mcp.call('archive_liquid_artifact', save)).toEqual({ error: 'RECEIPT_REQUIRED' });
  const file = join(paths.workspace, 'candidate.json');
  writeFileSync(file, JSON.stringify(batch));
  const report = await mcp.call('verify_effect', { candidate_file_path: 'candidate.json' });
  expect(report).toMatchObject({ passed: true, verifierMutationScore: '5/5',
    shortApprovalCode: expect.stringMatching(/^D-/), authorized_targets_digest: expect.stringMatching(/^[a-f0-9]{64}$/) });
  expect(report.approvalCardMarkdown).toContain(report.change_digest);
  writeFileSync(file, '{}');
  const execution = await mcp.call('request_grant_and_execute', { change_digest: report.change_digest, rationale: 'bound' });
  expect(execution).toMatchObject({ expected: 279, settled: false, confirmed: 277, pending: 1,
    referencePolicy: 'OPAQUE_AUDIT_ONLY', receiptScope: 'grant',
    signedReceipts: { confirmed: 277 }, change_digest: report.change_digest });
  expect(await mcp.call('archive_liquid_artifact', save)).toEqual({ error: 'SETTLED_RECEIPT_REQUIRED' });
  const skipped = live.faults.skipped!, lost = live.faults.lost!;
  expect(live.applied.has(skipped.effectId)).toBe(false);
  expect(live.applied.get(lost.effectId)).toEqual(lost);
  const exceptions = await clearinghouse.listExceptions();
  const refFor = (effectId: string) => exceptions.find(e => e.effectId === effectId)!.targetRef;
  const skippedRef = refFor(skipped.effectId), lostRef = refFor(lost.effectId);
  expect(skippedRef).toMatch(/^R-[a-f0-9]{20}$/);
  expect(lostRef).toMatch(/^R-[a-f0-9]{20}$/);
  expect(lostRef).not.toBe(skippedRef);
  expect(execution.exceptions).toEqual(expect.arrayContaining([
    expect.objectContaining({ targetRef: skippedRef, kind: 'SKIPPED', reasonCode: 'PREFERENCE_CHANGED' }),
    expect.objectContaining({ targetRef: lostRef, kind: 'UNCERTAIN', reasonCode: 'RECEIPT_LOST' }),
  ]));
  const receipt = await mcp.call('reconcile_and_read_receipt', { resource_scope: batch.resourceScope });
  expect(receipt).toMatchObject({ settled: true, expected: 279, confirmed: 278, pending: 0,
    referencePolicy: 'OPAQUE_AUDIT_ONLY', receiptScope: 'grant', change_digest: report.change_digest,
    signedReceipts: { confirmed: 278 }, checkpointSignature: expect.any(String) });
  expect(receipt.exceptions).toEqual(expect.arrayContaining([
    expect.objectContaining({ targetRef: skippedRef, kind: 'SKIPPED', reasonCode: 'PREFERENCE_CHANGED' }),
    expect.objectContaining({ targetRef: lostRef, kind: 'RECONCILED_CONFIRMED', reasonCode: 'APPLIED' }),
  ]));
  expect(receipt.receiptCardMarkdown).toContain(lostRef);
  for (const view of [execution, receipt]) for (const entry of view.exceptions)
    expect(Object.keys(entry).sort()).toEqual(['attemptId','detail','kind','reasonCode','seq','signature','targetRef']);
  for (const target of [skipped, lost]) expect(JSON.stringify(receipt)).not.toContain(target.targetId);
  expect([...live.applied.values()]).toEqual(batch.items.filter(i => i.effectId !== skipped.effectId));
  writeFileSync(join(paths.workspace, 'analysis.py'), 'print("historical script")');
  expect(await mcp.call('archive_liquid_artifact', { ...save, notes: mcp.api.token })).toHaveProperty('error');
  const saved = await mcp.call('archive_liquid_artifact', save);
  expect(saved.archived).toBe(true);
  expect(mcp.api.trace.at(-1)).toEqual({ tool: 'archive_liquid_artifact', script_path: save.script_path, result: saved });
  expect(saved.indexBytes).toBeLessThanOrEqual(2048);

  const next = await fixture(members, 'lab', options.liquidArchive);
  await using second = await connect(next.options);
  const context = await second.call('read_task_context');
  expect(context.precedent_indexes).toMatchObject([{ issueRef: '#323', artifactId: saved.artifactId,
    receiptDigest: receipt.signedReceipts.digest }]);
  expect(JSON.stringify(context)).not.toContain('historical script');
  const script = join(context.precedents_dir, saved.artifactId, 'analysis.py');
  expect(readFileSync(script, 'utf8')).toContain('historical script');
  expect(statSync(script).mode & 0o222).toBe(0);
  const verified = await second.call('verify_effect', { batch: next.batch });
  expect(verified.passed).toBe(true);
  expect(await second.call('request_grant_and_execute', { change_digest: verified.change_digest, rationale: 'reviewed' }))
    .toMatchObject({ expected: 150, confirmed: 150, pending: 0, settled: true, exceptions: [] });
  expect([...next.live.applied.values()]).toEqual(next.batch.items);
  second.api.dispose();
  expect(existsSync(context.precedents_dir)).toBe(false);
  expect(() => second.api.authenticate(second.api.token)).toThrow('TURN_CLOSED');
  await using resumed = await connect({ ...next.options, allowedArtifactIds: [] });
  expect(await resumed.call('read_task_context')).toMatchObject({ precedents_dir: null, precedent_indexes: [] });
}, 300_000);

if (process.platform === 'darwin') it('prepares a disposable Seatbelt launcher outside all worker-writable trees', () => {
  const paths = localPaths();
  const snapshot = join(paths.workspace, 'snapshot');
  writeFileSync(snapshot, 'source');
  const launch = selectIsolationDriver().prepareLaunch({
    ...paths, readonlyPaths: [snapshot], instructions: resolve('dsh/LAB_AGENTS.md'),
    patches: [resolve('dsh/lab.patch.yml')], skillsDir: resolve('skills'),
  });
  try {
    const wrapper = readFileSync(launch.dshBin, 'utf8');
    const patch = readFileSync(launch.extraPatches[0], 'utf8');
    expect(launch.dshBin.startsWith(root + '/')).toBe(false);
    expect(patch).toContain('bash-sandbox\n  disabled: true');
    expect(patch).toContain('@deepseek-ai/dsh-bash-local');
    for (const term of ['/usr/bin/sandbox-exec', '(literal \\"/\\")', '/private/var/db/dyld', '/private/preboot',
      '/private/var/db/timezone', '(deny process-info* (target others))', '(deny file-write*', snapshot,
      resolve('node_modules'), resolve('package.json'), resolve('skills')]) expect(wrapper).toContain(term);
  } finally { launch.cleanup(); }
  expect(existsSync(dirname(launch.dshBin))).toBe(false);
});

it.each(['darwin', 'linux'] as const)('sets the confined bash timeout budget on %s', platform => {
  const paths = localPaths();
  const dockerBin = join(root, 'docker');
  writeFileSync(dockerBin, '#!/bin/sh\necho \'["name=rootless"]\'\n', { mode: 0o700 });
  const driver = platform === 'linux' ? new LinuxContainerIsolationDriver({ dockerBin }) : selectIsolationDriver(platform);
  const spec = { ...paths, readonlyPaths: [], instructions: resolve('dsh/LAB_AGENTS.md'),
    patches: [resolve('dsh/lab.patch.yml')] };
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    // Exercise driver preparation only. The Linux probe uses the local rootless stub above.
    Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
    const launch = driver.prepareLaunch(spec);
    try {
      expect(parse(readFileSync(launch.extraPatches[0], 'utf8'))).toEqual([
        { id: 'bash-sandbox', disabled: true },
        { insert: [{ id: 'lab-bash', name: expect.stringContaining('@deepseek-ai/dsh-bash-local'),
          config: { timeoutMs: 30_000, maxTimeoutMs: 600_000 } }] },
      ]);
    } finally { launch.cleanup(); }
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});

it('validates the advertised single-candidate schema and reports safe parse errors', async () => {
  const { options, batch, paths } = await fixture(members);
  await using mcp = await connect(options);
  const schema = (await mcp.client.listTools()).tools.find(t => t.name === 'verify_effect')!.inputSchema;
  expect(schema).toMatchObject({ type: 'object', minProperties: 1, maxProperties: 1, additionalProperties: false,
    properties: { batch: { type: 'object', properties: { selfReportedTestsPassed: {
      description: 'Optional batch metadata only. Ignored as verification evidence. Omit.',
    } } }, candidate_file_path: { type: 'string' } } });
  const path = join(paths.workspace, 'candidate.json');
  const fromFile = { candidate_file_path: 'candidate.json' };
  writeFileSync(path, JSON.stringify(batch));
  const inline = await mcp.call('verify_effect', { batch });
  expect(inline.passed).toBe(true);
  expect(await mcp.call('verify_effect', fromFile)).toMatchObject({ passed: true, change_digest: inline.change_digest });
  for (const args of [{}, { ...fromFile, batch }])
    expect(await mcp.call('verify_effect', args)).toEqual({ error: 'SPECIFY_ONE_CANDIDATE' });
  expect(await mcp.call('verify_effect', { ...fromFile, batch: null })).toEqual({ error: 'INVALID_BATCH' });
  expect(await mcp.call('verify_effect', { batch, selfReportedTestsPassed: true })).toHaveProperty('error');
  writeFileSync(path, 'broken private candidate: ' + paths.sessionHome);
  expect(await mcp.call('verify_effect', fromFile)).toEqual({ error: 'INVALID_CANDIDATE_JSON' });
  const invalid = { secretValue: paths.sessionHome };
  writeFileSync(path, JSON.stringify(invalid));
  for (const args of [fromFile, { batch: invalid }])
    expect(await mcp.call('verify_effect', args)).toEqual({ error: 'INVALID_BATCH' });
});

it('keeps prior grants out of current evidence and clears evidence on failed execution', async () => {
  const { options, paths, batch } = await fixture(members);
  const { clearinghouse: ledger } = options;
  const { resourceScope } = batch;
  const prior = { grantId: 'previous', resourceScope, reservationId: 'previous-reservation' };
  await ledger.issueGrant({ ...prior, issueRef: '#1', grantedBudget: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    approverId: 'owner', changeDigest: digest('other-change'), authorizedTargetsDigest: digest('other-set') });
  const fencingEpoch = await ledger.reserveAndAcquireEpoch({ ...prior, requestedBudget: 1 });
  await ledger.prepareAttempt({ ...prior, fencingEpoch, attemptId: 'old', effectId: 'earlier', targetDigest: digest('earlier') });
  await ledger.markMayHaveApplied('old', fencingEpoch);
  await ledger.settleAttempt({ attemptId: 'old', outcome: 'CONFIRMED', appliedCount: 1, totalCount: 1,
    evidenceSummary: 'APPLIED', evidenceDigest: digest('done') });
  await ledger.releaseReservation(prior.reservationId);
  await using mcp = await connect(options);
  const reconcile = () => mcp.call('reconcile_and_read_receipt', { resource_scope: resourceScope });
  const before = await reconcile();
  expect(before).toMatchObject({ receiptScope: 'resource', confirmed: 1 });
  expect(before).not.toHaveProperty('change_digest');
  const save = { script_path: 'run.sh', summary: 'current', notes: 'proof' };
  writeFileSync(join(paths.workspace, save.script_path), 'echo ok');
  expect(await mcp.call('archive_liquid_artifact', save)).toEqual({ error: 'RECEIPT_REQUIRED' });
  const execute = async () => {
    const { change_digest } = await mcp.call('verify_effect', { batch });
    return mcp.call('request_grant_and_execute', { change_digest, rationale: 'reviewed' });
  };
  const execution = await execute();
  expect(execution).toMatchObject({ receiptScope: 'grant', confirmed: 150 });
  const current = await reconcile();
  expect(current).toMatchObject({ receiptScope: 'grant', change_digest: execution.change_digest, confirmed: 150,
    signedReceipts: execution.signedReceipts });
  const aggregate = await ledger.buildAggregateReceipt(resourceScope);
  expect(aggregate.confirmed).toBe(151);
  expect(aggregate.signedReceipts.digest).not.toBe(current.signedReceipts.digest);
  const saved = await mcp.call('archive_liquid_artifact', save);
  const { index } = await readLiquidArtifact(options.liquidArchive, saved.artifactId);
  expect(index.receiptDigest).toBe(current.signedReceipts.digest);
  expect(await execute()).toEqual({ error: 'BUDGET_EXCEEDED' });
  expect(await reconcile()).toMatchObject({ receiptScope: 'resource', confirmed: 151 });
  expect(await mcp.call('archive_liquid_artifact', save)).toEqual({ error: 'RECEIPT_REQUIRED' });
}, 180_000);

it('extracts only the final structured DSH failure and scrubs credentials before truncation', () => {
  const error = { code: 'RATE_LIMIT', status: 429, requestId: 'req-456',
    message: 'slow down\nBearer private-value\r\nAPI_KEY="sensitive" sk-privatekey turn-secret ' + 'x '.repeat(300) };
  const result = { finishReason: 'error', events: [
    { type: 'turn/end', data: { reason: { kind: 'completed' } } },
    { type: 'turn/end', data: { reason: { kind: 'error', error } } },
    { type: 'step/start' },
  ] } as unknown as RunResult;
  const failure = new DshIncompleteError(result, ['turn-secret']);
  expect(failure).toMatchObject({ finishReason: 'error', code: 'RATE_LIMIT', status: 429, requestId: 'req-456' });
  expect(failure.message).toMatch(/^DSH_INCOMPLETE: error \[RATE_LIMIT HTTP 429\] slow down/);
  expect(failure.safeDetail!.length).toBeLessThanOrEqual(256);
  expect(failure.message).not.toMatch(/[\r\n]|private|sensitive|turn-secret/);
  expect(new DshIncompleteError({ ...result, finishReason: null, events: [] }).message).toBe('DSH_INCOMPLETE: null');
});

it('classifies only trailing DSH status markers', () => {
  for (const marker of ['[exit code: 127]', '[timed out after 30000ms]', '[killed by signal: SIGTERM]', '[stopped: cancelled]']) {
    expect(parseShellToolFailure('stdout\r\n' + marker + '\n')).toBe(true);
    expect(parseShellToolFailure(marker + '\n[exit code: 0]')).toBe(true);
    expect(parseShellToolFailure(marker + '\nnormal output')).toBe(false);
  }
  for (const text of ['[exit code: 0]', 'example [exit code: 1]', '[exit code: 1]\nnext\n[exit code: 0]'])
    expect(parseShellToolFailure(text)).toBe(false);
});

it('rejects expired turns before session creation', async () => {
  const sessions = new SessionManager((await runtimeDb()).client, { scratchRoot: root });
  const endpoint = { binding: { ...binding, exp: 1 }, mode: 'hot-chat' as const, workspace: root,
    token: 'expired', url: 'http://127.0.0.1', readonlyPaths: [] };
  await expect(new DshRunner(sessions).runHotChat({ endpoint, prompt: 'test' })).rejects.toThrow('EXPIRED_TURN_TOKEN');
  expect(readdirSync(root)).toEqual([]);
});

it.each([[10, 60_000, 8_000], [2, 60_000, 2_000], [10, 500, 500]])(
  'clamps the runner deadline with %i seconds of token life and a %i ms caller budget', async (ttl, timeoutMs, expected) => {
    const sessions = new SessionManager((await runtimeDb()).client, { scratchRoot: root });
    const turn = await startTestTurn(sessions, binding, 'hot-chat');
    cleanups.push(turn.close);
    const { workspace } = turn.paths;
    const now = 1_800_000_000_000;
    const endpoint = { binding: { ...binding, exp: now / 1000 + ttl }, mode: 'hot-chat' as const,
      workspace, token: 'offline', url: 'http://127.0.0.1', readonlyPaths: [] };
    vi.useFakeTimers({ now, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const run = vi.spyOn(HarnessSession.prototype, 'run').mockImplementation(() => new Promise(() => {}));
    try {
      const task = new DshRunner(sessions).runHotChat({ endpoint, session: turn.paths, prompt: 'test', timeoutMs, env: {} });
      const timeout = expect(task).rejects.toThrow('DSH_TIMEOUT');
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(run).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await timeout;
      expect(vi.getTimerCount()).toBe(0);
    } finally { run.mockRestore(); vi.useRealTimers(); }
  });

it('resumes stock DSH from encrypted MySQL logs across scratch roots and skips identical snapshots', async () => {
  const db = await runtimeDb();
  const encryptionKey = randomBytes(32);
  const first = new SessionManager(db.client, { encryptionKey, scratchRoot: join(root, 'pod-a') });
  const second = new SessionManager(db.createClient(), { encryptionKey, scratchRoot: join(root, 'pod-b') });
  const prompts: string[] = [];
  const model = createServer(async (req, res) => {
    if (req.url === '/mcp') return void res.writeHead(404).end();
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    prompts.push(Buffer.concat(chunks).toString());
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(stream());
  });
  const snapshot = async () => (await db.client.query<{
    snapshot_version: string; session_log: Buffer; project_segment: Buffer; encryption_key_id: Buffer;
    updated_at: string; last_event_id: Buffer;
  }>('SELECT snapshot_version, session_log, project_segment, encryption_key_id, updated_at, last_event_id FROM runtime_sessions'))[0];
  try {
    model.listen(0, '127.0.0.1');
    await once(model, 'listening');
    const url = 'http://127.0.0.1:' + (model.address() as AddressInfo).port;
    const env = { PATH: process.env.PATH, DEEPSEEK_API_KEY: 'offline', DEEPSEEK_BASE_URL: url };
    const mode = 'hot-chat' as const;
    const turn = (manager: SessionManager, prompt: string) => manager.runExclusive(binding, mode, async session => {
      const { workspace, sessionHome, sessionId } = session;
      const endpoint = { mode, workspace, binding, token: 'offline', url: url + '/mcp', readonlyPaths: [] };
      const result = await new DshRunner(manager).runHotChat({ session, endpoint, prompt, env });
      expect(result.finishReason).toBe('completed');
      const [segment] = readdirSync(join(sessionHome, 'sessions'));
      return { workspace, segment, log: readFileSync(join(sessionHome, 'sessions', segment, sessionId, 'session.v4.jsonl.zstd')) };
    });
    const initial = await turn(first, 'Remember marker ZK3781.');
    expect(existsSync(dirname(initial.workspace))).toBe(false);
    const row = await snapshot();
    expect(Number(row.snapshot_version)).toBe(1);
    expect(row.project_segment.toString()).toBe(initial.segment);
    expect(row.encryption_key_id.toString()).toBe('default');
    expect(row.session_log.equals(initial.log)).toBe(false);
    expect(row.session_log.length).toBe(initial.log.length + 28);
    const resumed = await turn(second, 'What was my marker?');
    expect(resumed.workspace).not.toBe(initial.workspace);
    expect(resumed.segment).toBe(initial.segment);
    expect(existsSync(dirname(resumed.workspace))).toBe(false);
    expect(prompts.at(-1)).toContain('ZK3781');
    const changed = await snapshot();
    expect(Number(changed.snapshot_version)).toBe(2);
    await first.runExclusive({ ...binding, triggerEventId: 'no-change' }, mode, async session => {
      expect(session.snapshotVersion).toBe(2);
      expect(hasPersistedSession(session.sessionHome, session.sessionId)).toBe(true);
    });
    expect(await snapshot()).toEqual(changed);
  } finally {
    model.closeAllConnections();
    model.close();
  }
}, 60_000);

it('fences expired writers, restores sibling logs, and rejects damaged snapshots before running', async () => {
  const db = await runtimeDb();
  const encryptionKey = randomBytes(32);
  const options = { scratchRoot: root, encryptionKey, renewIntervalMs: 60_000 };
  const first = new SessionManager(db.client, options);
  const second = new SessionManager(db.createClient(), options);
  const file = 'session.v4.jsonl.zstd';
  const write = (home: string, id: string, data: string) => {
    const dir = join(home, 'sessions', '--original--', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, file), data);
    writeFileSync(join(dir, 'session.lock'), 'ignore');
  };
  await expect(first.runExclusive(binding, 'lab', async stale => {
    write(stale.sessionHome, stale.sessionId, 'stale');
    await db.client.execute('UPDATE runtime_domains SET lease_until=UTC_TIMESTAMP(3)');
    await second.runExclusive(binding, 'lab', async current => {
      expect(current.leaseEpoch).toBeGreaterThan(stale.leaseEpoch);
      write(current.sessionHome, current.sessionId, 'current');
      write(current.sessionHome, 'child~0020id', 'child');
    });
    expect(await stale.verifyLease()).toBe(false);
  })).rejects.toThrow('SESSION_LEASE_LOST');
  await first.runExclusive(binding, 'lab', async paths => {
    const base = join(paths.sessionHome, 'sessions', '--original--');
    expect(readFileSync(join(base, paths.sessionId, file), 'utf8')).toBe('current');
    expect(readFileSync(join(base, 'child~0020id', file), 'utf8')).toBe('child');
    expect(readdirSync(join(base, paths.sessionId))).toEqual([file]);
  });
  const run = vi.fn(async () => 0);
  await expect(new SessionManager(db.client, { ...options, encryptionKey: randomBytes(32) })
    .runExclusive(binding, 'lab', run)).rejects.toThrow('SESSION_SNAPSHOT_CORRUPT');
  await db.client.execute('UPDATE runtime_sessions SET snapshot_digest=?', [randomBytes(32)]);
  await expect(first.runExclusive(binding, 'lab', run)).rejects.toThrow('SESSION_SNAPSHOT_CORRUPT');
  expect(run).not.toHaveBeenCalled();
  expect(readdirSync(root)).toEqual([]);
});

it('bounds snapshots and cleans read-only scratch trees without following links', async () => {
  const db = await runtimeDb();
  const sessions = new SessionManager(db.client, { scratchRoot: root, maxSnapshotBytes: 128 });
  const outside = join(root, 'outside');
  mkdirSync(outside, { mode: 0o555 });
  for (const link of [true, false]) {
    await expect(sessions.runExclusive(binding, 'lab', async paths => {
      const dir = join(paths.sessionHome, 'sessions', '--original--', paths.sessionId);
      mkdirSync(dir, { recursive: true });
      const log = join(dir, 'session.v4.jsonl.zstd');
      if (link) symlinkSync(outside, log);
      else writeFileSync(log, Buffer.alloc(129));
      chmodSync(dir, 0o555);
    })).rejects.toThrow(link ? 'SESSION_PATH_DENIED' : 'SESSION_SNAPSHOT_TOO_LARGE');
    expect(statSync(outside).mode & 0o777).toBe(0o555);
    expect(readdirSync(root)).toEqual(['outside']);
  }
});

function hotInput(ttl = 120) {
  const session = { ...localPaths('hot-chat'), sessionId: sessionKey(binding) };
  const endpoint = { binding: { ...binding, exp: Math.floor(Date.now() / 1000) + ttl }, mode: session.mode,
    workspace: session.workspace, readonlyPaths: [], token: 'offline', url: 'http://localhost/mcp' };
  // Supply an already-leased workspace. These timer tests must never open a database connection.
  const runner = new DshRunner(new SessionManager({} as MysqlClient));
  const onTiming = vi.fn();
  return { runner, input: { session, endpoint, prompt: 'test', env: {}, onTiming } };
}

it.each([false, true])('hot-chat contract maps DashScope behind a proxy and preserves explicit settings (%s)', async override => {
  const { runner, input } = hotInput();
  const env = { provider: 'openai-compatible', model: 'deepseek-v4-flash', DEEPSEEK_API_KEY: 'offline',
    DEEPSEEK_BASE_URL: 'http://detent-lab-proxy:8080/v1', BOT_MODEL_COMPAT: 'dashscope',
    ...(override ? { BOT_REASONING_EFFORT: 'high', BOT_MAX_TOKENS: '512' } : {}) };
  const worker = { ...input.session, ...input.endpoint };
  expect(workerEnv({ ...worker, env }).BOT_MODEL_COMPAT).toBe('dashscope');
  expect(() => workerEnv({ ...worker, env: { ...env, BOT_MODEL_COMPAT: 'invalid' } })).toThrow();
  const run = vi.spyOn(HarnessSession.prototype, 'run').mockImplementation(async function (this: HarnessSession) {
    const { options } = this.harness.client;
    const effort = override ? 'high' : 'low';
    expect(options).toMatchObject({ reasoningEffort: effort, maxTokens: override ? 512 : 2048,
      env: { BOT_MODEL_COMPAT: 'dashscope', BOT_REASONING_EFFORT: effort } });
    const [patch] = parse(readFileSync('dsh/openai-compatible.patch.yml', 'utf8'), {
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (js: string) =>
        Function('process', 'return (' + js + ')')({ env: options.env }) }],
    });
    const route = patch.config.providers['openai-compatible'];
    expect(route.compat).toMatchObject({ thinkingFormat: 'qwen', maxTokensField: 'max_tokens', supportsReasoningEffort: true });
    expect(route.models[0].reasoningEfforts).toEqual({
      off: null, minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'max',
    });
    return { events: [], finishReason: 'completed', finalResponse: 'ok' } as unknown as RunResult;
  });
  try { await runner.runHotChat({ ...input, env }); }
  finally { run.mockRestore(); }
});

it.each([[120, 9_000, 69_000], [40, 8_000, 38_000], [120, 25_000, 80_000]])(
  'hot-chat contract bounds init and turn with ttl=%i and init=%i', async (ttl, init, total) => {
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const { runner, input } = hotInput(ttl);
    const run = vi.spyOn(HarnessSession.prototype, 'run').mockImplementation((_, options) => {
      const start = () => options!.onNotification!({ method: 'session.event', params: {
        sessionId: input.session.sessionId, event: { type: 'turn/start' },
      } });
      setTimeout(start, init);
      setTimeout(start, init + 1000);
      return new Promise(() => {});
    });
    try {
      const timeout = expect(runner.runHotChat(input)).rejects.toThrow('DSH_TIMEOUT');
      await vi.advanceTimersByTimeAsync(total - 1);
      expect(input.onTiming).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await timeout;
      expect(vi.getTimerCount()).toBe(0);
    } finally { run.mockRestore(); vi.useRealTimers(); }
  });

it.each([
  { ttl: 120, repeat: false, delay: 2500 }, { ttl: 120, repeat: true, delay: 0 }, { ttl: 10, repeat: false, delay: 0 },
])('hot-chat contract aborts fruitless wait_agent in $delay ms (repeat=$repeat)', async ({ ttl, repeat, delay }) => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout', 'performance'] });
  const { runner, input } = hotInput(ttl);
  const run = vi.spyOn(HarnessSession.prototype, 'run').mockImplementation((_, options) => {
    const send = (event: unknown) => options!.onNotification!({ method: 'session.event',
      params: { sessionId: input.session.sessionId, event } });
    const wait = (callId: string) => send({ type: 'tool/call', data: { name: 'wait_agent', callId, arguments: '{}' } });
    send({ type: 'turn/start' });
    wait('a');
    if (repeat) {
      send({ type: 'tool/result', data: { message: { toolCallId: 'a' } } });
      wait('b');
    }
    return new Promise(() => {});
  });
  try {
    await expect(runner.runHotChat({ ...input, fruitlessWaitMs: 0 })).rejects.toThrow();
    input.onTiming.mockClear();
    const abort = expect(runner.runHotChat(input)).rejects.toThrow('DSH_SPIN_ABORTED');
    await vi.advanceTimersByTimeAsync(delay);
    await abort;
    expect(input.onTiming).toHaveBeenCalledWith(expect.objectContaining({ reasonCode: 'DSH_SPIN_ABORTED',
      subagentWaitMs: delay, fruitlessWaits: repeat ? 2 : 1, activeSubagents: 0 }));
    expect(vi.getTimerCount()).toBe(0);
  } finally { run.mockRestore(); vi.useRealTimers(); }
});

it('hot-chat contract snapshots only validated read-only task facts and reflects the registered tools', async () => {
  const { input } = hotInput();
  const updatedAt = '2026-12-01T12:00:00Z';
  const taskFacts = runtimeTaskFactsSchema.parse({
    units: [{ unitId: 'one', unitKind: 'delivery', title: 'one', status: 'waiting_approval', impactSummary: 'ok', updatedAt }],
    pendingApprovals: [{ unitId: 'one', shortCode: 'D-1234ABCD', kind: 'job_trigger', riskTier: 'T2',
      requiredRoles: ['owner'], minApprovals: 1, expiresAt: updatedAt }],
    observations: [{ resourceScope: 'example', summary: 'healthy', observedAt: updatedAt }],
  });
  const options = { binding, mode: input.session.mode, session: input.session, secret: randomBytes(32),
    contract: owner, userIntent: 'status', liquidArchive: {} as MysqlClient, allowedArtifactIds: [] };
  const invalid = { ...taskFacts, observations: [{ ...taskFacts.observations![0], extra: true }] };
  await expect(createRuntimeMcpTools({ ...options, taskFacts: invalid })).rejects.toThrow();
  const snapshot = structuredClone(taskFacts);
  await using chat = await connect({ ...options, taskFacts });
  taskFacts.units![0].title = 'mutated';
  expect((await chat.client.listTools()).tools.map(t => t.name)).toEqual(['read_task_context']);
  expect(await chat.call('read_task_context')).toMatchObject({
    mode: 'hot-chat', available_tools: ['read_task_context'], task_facts: snapshot,
  });
});

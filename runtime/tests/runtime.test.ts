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
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { parse } from 'yaml';
import { digest } from '../../effects/src/index.js';
import { archiveLiquidArtifact, assertCleanSession, buildLinuxContainerArgs, createRuntimeMcpTools,
  DshIncompleteError, DshRunner, extractTelemetry, LinuxContainerIsolationDriver, parseShellToolFailure, hasPersistedSession, listLiquidPrecedentIndexes, materializePrecedentDir,
  selectIsolationDriver, SessionManager, signTurnToken, startRuntimeMcpServer, verifyTurnToken,
  workerEnv, workspaceFile, type ProgressMilestone, type TurnBinding } from '../src/index.js';
import { createOrderConfirmationWorld, createRenewalReminderWorld, prepareScenario, type TargetWorld } from './scenarios/open-delivery-worlds.js';

let orders: TargetWorld, members: TargetWorld;
let root: string, archiveRoot: string;
const cleanups: (() => void)[] = [];
beforeAll(() => {
  orders = createOrderConfirmationWorld();
  members = createRenewalReminderWorld();
}, 30_000);
afterAll(() => { orders.dispose(); members.dispose(); });
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'detent-runtime-')));
  archiveRoot = join(root, 'archive');
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  const dirs = [root];
  for (const dir of dirs) {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true }))
      if (entry.isDirectory()) dirs.push(join(dir, entry.name));
  }
  rmSync(root, { recursive: true, force: true });
});

function fixture(world = orders) {
  const scenario = prepareScenario(world, join(root, 'data'), archiveRoot);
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
  const { options, snapshot } = fixture();
  const { sessions, binding } = options;
  const paths = sessions.open(binding, mode);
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
    const input = { prompt: 'Report readiness.', endpoint, env, timeoutMs: 25_000,
      readonlyPaths: [snapshot], onProgress: (p: ProgressMilestone) => milestones.push(p) };
    const result = await (mode === 'lab' ? runner.runIsolatedLab(input) : runner.runHotChat(input));
    expect(result.finishReason).toBe('completed');
    expect(mcp.authenticated).toEqual(expect.arrayContaining(['initialize', 'tools/list', 'tools/call']));
    expect(mcp.trace[0].result.issue_ref).toBe('#323');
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
  const paths = new SessionManager(root).open(binding, mode);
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
  exp: Math.floor(Date.now() / 1000) + 300,
};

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

it('persists unit and shared domain boundaries and recognizes only a v4 compressed log', () => {
  const sessions = new SessionManager(root);
  const first = sessions.open(binding);
  expect(first.key).toBe('2-323-engineering');
  for (const dir of [first.sessionHome, first.workspace, first.tmpDir]) expect(statSync(dir).mode & 0o777).toBe(0o700);
  const next = new SessionManager(root);
  expect(next.open(binding)).toEqual(first);
  expect(next.open(binding, 'hot-chat').sessionHome).not.toBe(first.sessionHome);
  expect(() => next.open({ ...binding, trustDomain: 'other' })).toThrow('TRUST_DOMAIN_ISOLATION_VIOLATION');
  const second = next.open({ ...binding, unitId: 'two', trustDomain: '../other' });
  expect(second.workspace.startsWith(root + '/')).toBe(true);
  expect(second.sessionHome).not.toBe(first.sessionHome);
  next.open({ ...binding, audienceLevel: 'confidential' });
  for (const unitId of ['one', 'new']) expect(() => sessions.open({ ...binding, unitId }))
    .toThrow('TRUST_DOMAIN_ISOLATION_VIOLATION');
  const dir = join(first.sessionHome, 'sessions', '--project--', first.sessionId);
  mkdirSync(dir, { recursive: true });
  for (const name of ['session.lock','session.v3.jsonl.zstd','session.v4.jsonl']) writeFileSync(join(dir, name), '');
  expect(hasPersistedSession(first.sessionHome, first.sessionId)).toBe(false);
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), '');
  expect(hasPersistedSession(first.sessionHome, first.sessionId)).toBe(true);
  expect(hasPersistedSession(first.sessionHome, 'other')).toBe(false);
});

it('rejects configured and resolved storage under Git, including missing children of aliases', () => {
  const repo = join(root, 'repo');
  mkdirSync(join(repo, '.git'), { recursive: true });
  symlinkSync(root, join(repo, 'out'));
  symlinkSync(repo, join(root, 'in'));
  for (const path of [join(repo, 'out'), join(repo, '.git'), join(root, 'in', 'new'), process.cwd()])
    expect(() => new SessionManager(path)).toThrow('GIT_DATA_ROOT_DENIED');
  expect(existsSync(join(repo, 'new'))).toBe(false);
});

it.each(['.env', '.credentials.yaml'])('fails before launching with %s in either tree', async filename => {
  const sessions = new SessionManager(root);
  const paths = sessions.open(binding);
  for (const dir of [paths.workspace, paths.sessionHome]) {
    mkdirSync(join(dir, 'nested'));
    const file = join(dir, 'nested', filename);
    writeFileSync(file, 'marker');
    expect(() => assertCleanSession(paths)).toThrow('UNEXPECTED_CREDENTIAL_FILE');
    await expect(sessions.runExclusive(binding, 'lab', async () => 1)).rejects.toThrow('UNEXPECTED_CREDENTIAL_FILE');
    rmSync(file);
  }
});

it('serializes only matching session homes, releasing locks after failure', async () => {
  const sessions = new SessionManager(root);
  const { promise, resolve } = Promise.withResolvers<void>();
  const events: number[] = [];
  const one = sessions.runExclusive(binding, 'lab', async () => { events.push(1); await promise; throw Error('end'); });
  const two = new SessionManager(root).runExclusive(binding, 'lab', async () => events.push(2));
  await sessions.runExclusive({ ...binding, issueIid: 325 }, 'lab', async () => events.push(3));
  expect(events).toEqual([1, 3]);
  resolve();
  await expect(one).rejects.toThrow('end');
  await two;
  expect(events).toEqual([1, 3, 2]);
});

it('constructs a bounded rootless container with only three writable mounts and rejects unsafe paths', () => {
  const paths = new SessionManager(root).open(binding);
  const snapshot = join(paths.workspace, 'snapshot');
  writeFileSync(snapshot, '');
  const spec = { ...paths, patches: [resolve('dsh/lab.patch.yml')], instructions: resolve('dsh/LAB_AGENTS.md'),
    readonlyPaths: [snapshot], skillsDir: resolve('skills') };
  const args = buildLinuxContainerArgs(spec);
  expect(args).toEqual(expect.arrayContaining(['--rm', '--read-only', '--cap-drop=ALL',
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
  expect(selectIsolationDriver('darwin').platform).toBe('darwin');
  expect(() => selectIsolationDriver('win32')).toThrow();
});

function liquid() {
  const { workspace } = new SessionManager(root).open(binding);
  const scriptPath = join(workspace, 'example.py');
  writeFileSync(scriptPath, 'print("program contents")');
  return { workspace, archiveRoot, scriptPath, issueRef: '#323', resourceScope: 'scope', effectFamily: 'external.invoke',
    classification: 'internal', summary: 'Reusable analysis', notes: 'evidence', schemaSignature: 'schema-v1',
    keyInvariants: ['current permission'], receiptDigest: digest('proof') } as const;
}

it('bounds the UTF-8 index, preserves structured metadata, filters audiences, and loads indexes alone', () => {
  const input = { ...liquid(), keyInvariants: ['binding'] };
  const saved = archiveLiquidArtifact({ ...input, summary: '🔑测"\n'.repeat(2000) });
  const dir = join(archiveRoot, saved.artifactId);
  const raw = readFileSync(join(dir, 'index.json'), 'utf8');
  expect(Buffer.byteLength(raw)).toBe(saved.indexBytes);
  expect(saved.indexBytes).toBeLessThanOrEqual(2048);
  expect(JSON.parse(raw)).toMatchObject({ schemaSignature: 'schema-v1', keyInvariants: ['binding'] });
  expect(raw).not.toContain('�');
  for (const name of ['example.py', 'index.json', 'evidence.json'])
    expect(statSync(join(dir, name)).mode & 0o777).toBe(0o400);
  expect(() => archiveLiquidArtifact({ ...input, keyInvariants: ['项'.repeat(5000)] })).toThrow('LIQUID_INDEX_TOO_LARGE');
  const hidden = archiveLiquidArtifact({ ...input, classification: 'restricted' });
  const query = { audienceMaxClassification: 'internal' } as const;
  expect(listLiquidPrecedentIndexes(archiveRoot, { ...query, effectFamily: 'git.propose' })).toEqual([]);
  expect(listLiquidPrecedentIndexes(archiveRoot, { audienceMaxClassification: 'public' })).toEqual([]);
  expect(listLiquidPrecedentIndexes(archiveRoot, { audienceMaxClassification: 'restricted', limit: 1 })).toHaveLength(1);
  const target = materializePrecedentDir(archiveRoot, join(input.workspace, 'precedents'), [saved.artifactId]);
  expect(existsSync(join(target, hidden.artifactId))).toBe(false);
  expect(statSync(join(target, saved.artifactId)).mode & 0o777).toBe(0o555);
  expect(statSync(join(target, saved.artifactId, 'example.py')).mode & 0o777).toBe(0o444);
  rmSync(join(dir, 'example.py'));
  rmSync(join(dir, 'evidence.json'));
  expect(listLiquidPrecedentIndexes(archiveRoot, query)).toEqual([JSON.parse(raw)]);
});

it('rejects secret-bearing contents and metadata, hard links, symlinks and out-of-tree files', () => {
  const input = { ...liquid(), keyInvariants: [] };
  const secret = randomUUID();
  for (const value of [{ summary: 'Bearer abc' }, { notes: secret }, { keyInvariants: ['api_key = "value"'] }])
    expect(() => archiveLiquidArtifact({ ...input, secrets: [secret], ...value })).toThrow('UNSAFE_LIQUID_ARTIFACT');
  writeFileSync(input.scriptPath, 'const key = "sk-secretvalue"');
  expect(() => archiveLiquidArtifact(input)).toThrow('UNSAFE_LIQUID_ARTIFACT');
  writeFileSync(input.scriptPath, 'print(1)');
  expect(() => archiveLiquidArtifact({ ...input, archiveRoot: process.cwd() })).toThrow('GIT_DATA_ROOT_DENIED');
  symlinkSync(input.scriptPath, join(input.workspace, 'symlink'));
  linkSync(input.scriptPath, join(input.workspace, 'hardlink'));
  for (const path of ['symlink', 'hardlink', '../session-home', input.scriptPath])
    expect(() => workspaceFile(input.workspace, path)).toThrow();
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
  const api = createRuntimeMcpTools(options);
  const server = api.tools();
  const client = new Client({ name: 'offline', version: '1' });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(left);
  await client.connect(right);
  return {
    api, client,
    async call(name: string, args: Record<string, unknown> = {}) {
      const response = await client.callTool({ name, arguments: args });
      const text = (response.content as { text: string }[])[0].text;
      return response.isError ? { error: text } : JSON.parse(text);
    },
    async [Symbol.asyncDispose]() { await client.close(); await server.close(); api.dispose(); },
  };
}

it('binds the whole signed turn and denies privileged operations in chat even via direct MCP calls', async () => {
  const { options } = fixture();
  const { binding, secret } = options;
  await using chat = await connect({ ...options, mode: 'hot-chat' });
  expect((await chat.client.listTools()).tools.map(t => t.name)).toEqual(['read_task_context']);
  expect((await chat.call('read_task_context')).issue_ref).toBe('#323');
  for (const name of names.filter(n => n !== 'read_task_context'))
    expect(await chat.call(name)).toMatchObject({ error: expect.stringMatching(/not found|READ_ONLY_TURN/) });
  expect(chat.api.trace.map(t => t.tool)).toEqual(['read_task_context']);
  for (const change of [{ audienceLevel: 'public' as const }, { unitId: 'two' }, { speakerId: 3 },
    { triggerEventId: 'other' }, { trustDomain: 'other' }]) {
    const token = signTurnToken({ ...binding, ...change }, secret);
    expect(() => chat.api.authenticate(token)).toThrow('TURN_BINDING_MISMATCH');
  }
  expect(() => createRuntimeMcpTools({ ...options, binding: { ...binding, audienceLevel: 'public' } }))
    .toThrow('AUDIENCE_CEILING_EXCEEDED');
});

it('rejects forged candidates, scope changes, missing grants, stale digests and unsafe workspace paths', async () => {
  const { options, batch, paths, live } = fixture();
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
  const { options, batch, paths, live } = fixture();
  const { clearinghouse } = options;
  await using mcp = await connect(options);
  expect((await mcp.client.listTools()).tools.map(t => t.name).sort()).toEqual(names);
  expect(await mcp.call('read_task_context')).toMatchObject({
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
  const refFor = (effectId: string) => clearinghouse.listExceptions().find(e => e.effectId === effectId)!.targetRef;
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

  const next = fixture(members);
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
}, 30_000);

if (process.platform === 'darwin') it('prepares a disposable Seatbelt launcher outside all worker-writable trees', () => {
  const paths = new SessionManager(root).open(binding);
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
  const paths = new SessionManager(root).open(binding);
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
  const { options, batch, paths } = fixture(members);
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
  const { options, paths, batch } = fixture(members);
  const { clearinghouse: ledger } = options;
  const { resourceScope } = batch;
  const prior = { grantId: 'previous', resourceScope, reservationId: 'previous-reservation' };
  ledger.issueGrant({ ...prior, issueRef: '#1', grantedBudget: 1, expiresAt: new Date(Date.now() + 60_000).toISOString(),
    approverId: 'owner', changeDigest: digest('other-change'), authorizedTargetsDigest: digest('other-set') });
  const fencingEpoch = ledger.reserveAndAcquireEpoch({ ...prior, requestedBudget: 1 });
  ledger.prepareAttempt({ ...prior, fencingEpoch, attemptId: 'old', effectId: 'earlier', targetDigest: digest('earlier') });
  ledger.markMayHaveApplied('old', fencingEpoch);
  ledger.settleAttempt({ attemptId: 'old', outcome: 'CONFIRMED', appliedCount: 1, totalCount: 1,
    evidenceSummary: 'APPLIED', evidenceDigest: digest('done') });
  ledger.releaseReservation(prior.reservationId);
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
  const aggregate = ledger.buildAggregateReceipt(resourceScope);
  expect(aggregate.confirmed).toBe(151);
  expect(aggregate.signedReceipts.digest).not.toBe(current.signedReceipts.digest);
  const saved = await mcp.call('archive_liquid_artifact', save);
  const index = JSON.parse(readFileSync(join(archiveRoot, saved.artifactId, 'index.json'), 'utf8'));
  expect(index.receiptDigest).toBe(current.signedReceipts.digest);
  expect(await execute()).toEqual({ error: 'BUDGET_EXCEEDED' });
  expect(await reconcile()).toMatchObject({ receiptScope: 'resource', confirmed: 151 });
  expect(await mcp.call('archive_liquid_artifact', save)).toEqual({ error: 'RECEIPT_REQUIRED' });
}, 30_000);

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
  const sessions = new SessionManager(root);
  const endpoint = { binding: { ...binding, exp: 1 }, mode: 'hot-chat' as const, workspace: root,
    token: 'expired', url: 'http://127.0.0.1', readonlyPaths: [] };
  await expect(new DshRunner(sessions).runHotChat({ endpoint, prompt: 'test' })).rejects.toThrow('EXPIRED_TURN_TOKEN');
  expect(readdirSync(root)).toEqual([]);
});

it.each([[10, 60_000, 8_000], [2, 60_000, 2_000], [10, 500, 500]])(
  'clamps the runner deadline with %i seconds of token life and a %i ms caller budget', async (ttl, timeoutMs, expected) => {
    const sessions = new SessionManager(root);
    const { workspace } = sessions.open(binding, 'hot-chat');
    const now = 1_800_000_000_000;
    const endpoint = { binding: { ...binding, exp: now / 1000 + ttl }, mode: 'hot-chat' as const,
      workspace, token: 'offline', url: 'http://127.0.0.1', readonlyPaths: [] };
    vi.useFakeTimers({ now, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const run = vi.spyOn(HarnessSession.prototype, 'run').mockImplementation(() => new Promise(() => {}));
    try {
      const task = new DshRunner(sessions).runHotChat({ endpoint, prompt: 'test', timeoutMs, env: {} });
      const timeout = expect(task).rejects.toThrow('DSH_TIMEOUT');
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(run).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await timeout;
      expect(vi.getTimerCount()).toBe(0);
    } finally { run.mockRestore(); vi.useRealTimers(); }
  });

import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig, SessionOrchestrator } from '@detent/core';
import { expect, it, onTestFinished, vi } from 'vitest';
import { PermissionGate } from '../../core/src/agent/permission-gate.js';
import { EphemeralSandbox, git } from '../../core/src/workspace/ephemeral-sandbox.js';
import { createWorkspaceTools } from '../../core/src/workspace/mcp-tools.js';
import { InMemoryDetentRepository } from '../../core/tests/memory-repository.js';
import { bareProjects } from '../../core/tests/bare-projects.js';
import { ClaudeCodeRunner } from '../src/runner.js';
import { initialized, mockMcpServer, remoteTools, writeJson } from './mock-mcp-server.js';

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: object };
function streamMessage(model: string, block: Block) {
  const usage = { input_tokens: 10, output_tokens: 5 };
  const message = { id: 'msg_' + randomUUID(), type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage };
  const delta = block.type === 'text' ? { type: 'text_delta', text: block.text }
    : { type: 'input_json_delta', partial_json: JSON.stringify(block.input) };
  return [
    { type: 'message_start', message },
    { type: 'content_block_start', index: 0, content_block: block.type === 'text' ? { type: 'text', text: '' } : { ...block, input: {} } },
    { type: 'content_block_delta', index: 0, delta },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: block.type === 'text' ? 'end_turn' : 'tool_use' }, usage },
    { type: 'message_stop' },
  ].map(e => 'event: ' + e.type + '\ndata: ' + JSON.stringify(e) + '\n\n').join('');
}

async function localModel(next: (messages: string, system: string, tools: string[]) => Block | Promise<Block>) {
  const model = createServer(async (req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    for await (const part of req) raw += part;
    const body = JSON.parse(raw);
    if (req.url?.startsWith('/v1/messages/count_tokens')) {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ input_tokens: 10 }));
      return;
    }
    const block: Block = body.stream && body.tools?.length ? await next(JSON.stringify(body.messages), JSON.stringify(body.system), body.tools.map((tool: {name: string}) => tool.name)) : { type: 'text', text: 'Done.' };
    res.writeHead(200, { 'Content-Type': 'text/event-stream' }).end(streamMessage(body.model, block));
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  onTestFinished(() => { model.close(); model.closeAllConnections(); });
  return 'http://127.0.0.1:' + (model.address() as AddressInfo).port;
}

it('runs a tool past 30 seconds through the real Claude CLI with one correlated, redacted step', async () => {
  const root = await mkdtemp(join(tmpdir(), 'detent-sdk-http-'));
  const toolId = 'toolu_long';
  const secret = 'fixture-service-key';
  const inputs: string[] = [];
  const baseUrl = await localModel(messages => {
    inputs.push(messages);
    return inputs.length === 1
      ? { type: 'tool_use', name: 'mcp__detent__detent_list_projects', id: toolId, input: { search: 'sample' } }
      : { type: 'text', text: 'Done.' };
  });
  const controller = new AbortController();
  try {
    const config = loadConfig({ AGENT_BASE_URL: baseUrl, JEV_API_KEY: secret });
    const repo = new InMemoryDetentRepository();
    const session = await repo.getOrCreateSession(1, 42, 'test');
    session.permissionMode = 'default';
    session.agentSessionId = randomUUID();
    const sandbox = { workspaceRoot: join(root, 'workspace'), agentHome: join(root, 'home'), rootDir: root };
    await Promise.all([mkdir(sandbox.workspaceRoot), mkdir(sandbox.agentHome)]);
    const gitlab = { ...await bareProjects(root), createIssueNote: vi.fn(), syncIssueStatusLabel: vi.fn() };
    gitlab.listProjects.mockImplementation(async () => {
      await delay(31_000);
      return [{ id: 7, path_with_namespace: 'matched ' + secret, default_branch: 'main' }];
    });
    const extensionTools = createWorkspaceTools(new EphemeralSandbox(config, repo, gitlab), sandbox, session.id)
      .filter(tool => tool.name === 'detent_list_projects');
    const gate = new PermissionGate({ extensionTools, repo, config, session, controller, workspaceRoot: sandbox.workspaceRoot, gitlab, checkpoint: vi.fn() });
    const progress = vi.fn();
    const result = await new ClaudeCodeRunner(config).run({
      session, gate, controller, sandbox, resume: false, prompt: 'List sample projects.', systemPrompt: '',
      extensionTools, externalMcpServers: [], progress,
    });
    expect(result).toBe('Done.');
    expect(gitlab.listProjects).toHaveBeenCalledExactlyOnceWith('sample', 25);
    expect(inputs.at(-1)).toContain('matched ***');
    expect(new Set(progress.mock.calls.map(([step]) => step.id))).toEqual(new Set([toolId]));
    expect(JSON.stringify(progress.mock.calls)).not.toContain(secret);
  } finally {
    controller.abort();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

it('offers Bash only if the turn sandbox can run an isolated command', async () => {
  const turns = await realpath(await mkdtemp(join(tmpdir(), 'detent-sdk-bash-')));
  onTestFinished(() => rm(turns, { recursive: true, force: true }));
  const root = join(turns, 'turn-a');
  const requests: string[] = [];
  const endpoint = createServer((req, res) => { requests.push(req.url!); res.end('reachable'); });
  endpoint.listen(0, '127.0.0.1');
  await once(endpoint, 'listening');
  onTestFinished(() => { endpoint.close(); endpoint.closeAllConnections(); });
  const url = 'http://127.0.0.1:' + (endpoint.address() as AddressInfo).port;
  expect(await (await fetch(url + '/control')).text()).toBe('reachable');
  const commands = ['sh build.sh', 'sh change-policy.sh', 'sh create-policy.sh', 'sh write-outside.sh', 'sh read-sibling.sh', 'sh edit-metadata.sh', 'sh edit-mcp.sh', 'sh add-agent.sh', 'node network.cjs', 'node network.cjs proxy', 'sh write-root.sh'];
  const command = commands.map((script, i) => script + '; echo probe-' + i + '=$?').join('\n');
  const input = { command };
  let called = false;
  let result: { content: unknown; is_error?: boolean } | undefined;
  const fileCalls: Block[] = [];
  const fileResults = new Map<string, { content: unknown; is_error?: boolean }>();
  let offered = false;
  const baseUrl = await localModel(async (messages, _system, tools) => {
    offered ||= tools.includes('Bash');
    if (!offered) return { type: 'text', text: 'No local terminal.' };
    if (called) {
      const blocks = JSON.parse(messages).flatMap((message: { content: unknown }) => message.content);
      for (const block of blocks) {
        if (block.tool_use_id === 'toolu_bash') result = block;
        else if (block.tool_use_id) fileResults.set(block.tool_use_id, block);
      }
      return fileCalls.shift() ?? { type: 'text', text: 'Done.' };
    }
    called = true;
    await register();
    return { type: 'tool_use', name: 'Bash', id: 'toolu_bash', input };
  });
  const config = loadConfig({ AGENT_BASE_URL: baseUrl });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'test');
  session.approvalMode = 'auto';
  session.permissionMode = 'default';
  session.agentSessionId = randomUUID();
  const workspaceRoot = join(root, 'workspace');
  const worktreeRoot = process.platform === 'darwin' ? join(root, 'worktrees') : join(workspaceRoot, 'projects');
  const scratch = process.platform === 'darwin' ? await realpath(await mkdtemp('/tmp/dt-')) : join(root, 'tmp');
  onTestFinished(() => rm(scratch, { recursive: true, force: true }));
  const sandbox = { workspaceRoot, rootDir: root, agentHome: join(root, 'home'), worktreeRoot, scratchDirectory: scratch };
  await mkdir(workspaceRoot, { recursive: true });
  await mkdir(worktreeRoot);
  if (process.platform === 'darwin') await symlink(worktreeRoot, join(workspaceRoot, 'projects'));
  const project = join(workspaceRoot, 'projects/app');
  for (const [slot, dir] of Object.entries({ project, scratch })) {
    const file_path = join(dir, 'native-result');
    fileCalls.push({ type: 'tool_use', id: 'toolu_write_' + slot, name: 'Write', input: { file_path, content: slot + '-written' } },
      { type: 'tool_use', id: 'toolu_read_' + slot, name: 'Read', input: { file_path } });
  }
  const deniedFiles = { root: join(workspaceRoot, 'native-root'), metadata: join(project, '.git/native-result') };
  for (const [slot, file_path] of Object.entries(deniedFiles))
    fileCalls.push({ type: 'tool_use', id: 'toolu_deny_' + slot, name: 'Write', input: { file_path, content: 'blocked' } });
  await mkdir(project, { recursive: true });
  await mkdir(sandbox.agentHome);
  await git(['init', '-b', 'main'], project, root);
  await git(['read-tree', '--empty'], project, root);
  await writeFile(join(project, '.mcp.json'), '{}');
  const gitConfig = await readFile(join(project, '.git/config'), 'utf8');
  await writeFile(join(workspaceRoot, 'AGENT.md'), 'policy');
  await symlink('AGENT.md', join(workspaceRoot, 'policy-link'));
  await writeFile(join(turns, 'sibling'), 'other turn');
  await writeFile(join(root, 'outside'), 'outside-marker');
  for (const [name, script] of Object.entries({
    'build.sh': `set -e
printf scratch > "$CLAUDE_CODE_TMPDIR/turn-result"
test "$(cat "$CLAUDE_CODE_TMPDIR/turn-result")" = scratch
if command -v brew >/dev/null; then brew --prefix >/dev/null; fi
node -p "'compiled'" > projects/app/result`,
    'change-policy.sh': 'printf overwritten > policy-link',
    'create-policy.sh': 'printf injected > notify.json',
    'write-root.sh': 'printf built > build-result.txt',
    'write-outside.sh': 'printf changed > ../outside',
    'read-sibling.sh': 'cat ../../sibling',
    'edit-metadata.sh': 'printf changed > projects/app/.git/config',
    'edit-mcp.sh': 'printf changed > projects/app/.mcp.json',
    'add-agent.sh': 'mkdir -p projects/app/.agent && touch projects/app/.agent/settings',
    'network.cjs': `const http = require('node:http');
const target = '${url}/bash';
const proxy = process.argv[2] && (process.env.http_proxy || process.env.HTTP_PROXY);
const req = http.get(proxy || target, proxy ? { path: target } : {}, res => {
  res.resume();
  process.exitCode = res.statusCode === 200 ? 0 : 1;
});
req.setTimeout(3000, () => req.destroy(Error('timeout')));
req.on('error', () => { process.exitCode = 1; });`,
  })) await writeFile(join(workspaceRoot, name), script);
  const controller = new AbortController();
  const gitlab = { ...await bareProjects(root), createIssueNote: vi.fn(), syncIssueStatusLabel: vi.fn() };
  const register = () => repo.upsertWorktree({ sessionId: session.id, directoryName: 'app', targetProjectId: 9,
    targetProjectPath: 'team/app', repoHttpUrl: 'https://example.test/app', branchName: 'main', baseBranch: 'main',
    status: 'ACTIVE', lastCommitSha: null, uncommittedDiff: null });
  const gate = new PermissionGate({ repo, config, session, controller, workspaceRoot, worktreeRoot, scratchDirectory: scratch, gitlab, checkpoint: vi.fn(),
    nativeGrant: { name: 'Bash', input } });
  await mkdir(scratch, { recursive: true });
  const isolated = process.platform !== 'linux' || spawnSync(fileURLToPath(new URL('../bin/turn-bash.sh', import.meta.url)), ['true'], {
    cwd: workspaceRoot, env: { ...process.env, DETENT_TURN_WORKSPACE: workspaceRoot, CLAUDE_CODE_TMPDIR: scratch },
  }).status === 0;
  const run = new ClaudeCodeRunner(config).run({ gate, session, sandbox, controller, resume: false,
    prompt: 'Check the workspace.', systemPrompt: '', progress: vi.fn(),
    extensionTools: [], externalMcpServers: [] });
  if (isolated) {
    await run;
    expect(offered).toBe(true);
    expect(result).toBeDefined();
    const output = JSON.stringify(result!.content);
    expect(output).toContain('probe-0=0');
    for (let i = 1; i < commands.length; i++) expect(output).toMatch(new RegExp('probe-' + i + '=[1-9]'));
    expect(await readFile(join(project, 'result'), 'utf8')).toBe('compiled\n');
    for (const [slot, dir] of Object.entries({ project, scratch })) {
      const written = fileResults.get('toolu_write_' + slot);
      expect(written, slot + ' ' + JSON.stringify(written?.content)).toBeDefined();
      expect(written!.is_error, slot + ' ' + JSON.stringify(written!.content)).not.toBe(true);
      expect(JSON.stringify(fileResults.get('toolu_read_' + slot)?.content)).toContain(slot + '-written');
      expect(await readFile(join(dir, 'native-result'), 'utf8')).toBe(slot + '-written');
    }
    for (const [slot, file] of Object.entries(deniedFiles)) {
      expect(fileResults.get('toolu_deny_' + slot)?.is_error).toBe(true);
      await expect(readFile(file)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  } else {
    await expect(run).rejects.toThrow(/bwrap.*user namespace/);
    expect(called).toBe(false);
    expect(result).toBeUndefined();
    await expect(readFile(join(project, 'result'))).rejects.toMatchObject({ code: 'ENOENT' });
  }
  expect(await readFile(join(project, '.git/config'), 'utf8')).toBe(gitConfig);
  expect(await readFile(join(project, '.mcp.json'), 'utf8')).toBe('{}');
  await expect(readFile(join(project, '.agent/settings'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(workspaceRoot, 'AGENT.md'), 'utf8')).toBe('policy');
  await expect(readFile(join(workspaceRoot, 'build-result.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await readFile(join(root, 'outside'), 'utf8')).toBe('outside-marker');
  expect(gitlab.createIssueNote).not.toHaveBeenCalled();
  expect(requests).toEqual(['/control']);
}, 20_000);

it('requires a Hub ask card before the real SDK dispatches a readonly external MCP tool', async () => {
  const server = await mockMcpServer((rpc, res) => {
    if (rpc.method === 'notifications/initialized') { res.writeHead(204).end(); return; }
    const result = rpc.method === 'initialize' ? initialized : { tools: [remoteTools[0]] };
    writeJson(res, { jsonrpc: '2.0', id: rpc.id, result });
  }, true);
  onTestFinished(() => server.close());
  const name = 'mcp__inventory__read_status';
  const input = { target: 'item' };
  let called = false;
  const baseUrl = await localModel(() => {
    if (called) return { type: 'text', text: 'Done.' };
    called = true;
    return { type: 'tool_use', id: 'toolu_inspect', name, input };
  });
  const root = await realpath(await mkdtemp(join(tmpdir(), 'detent-mcp-ask-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sandbox = { rootDir: root, agentHome: join(root, 'home'), workspaceRoot: join(root, 'workspace'), hubPermissions: { ask: [name] } };
  await Promise.all([mkdir(sandbox.agentHome), mkdir(sandbox.workspaceRoot)]);
  const config = loadConfig({ AGENT_BASE_URL: baseUrl });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'inspect');
  session.agentSessionId = randomUUID();
  session.approvalMode = 'auto';
  const controller = new AbortController();
  const gate = new PermissionGate({ config, repo, session, controller, workspaceRoot: sandbox.workspaceRoot, speakerAuthorized: true,
    checkpoint: async () => {}, channel: { createNote: async () => ({ id: 1 }), syncStatusLabel: async () => {} },
    capabilities: [{ name: 'inventory', enabled: true, tools: [], mcpServer: { name: 'inventory', url: server.url, type: 'http',
      toolPolicies: { read_status: 'readonly' }, rawToolNames: { read_status: 'read.status' } } }] });
  await expect(new ClaudeCodeRunner(config).run({ gate, controller, session, sandbox, prompt: 'Inspect item', systemPrompt: '',
    resume: false, progress() {}, extensionTools: [], externalMcpServers: gate.externalMcpServers }))
    .rejects.toMatchObject({ approval: { status: 'PENDING', toolName: 'inventory__read_status', toolInput: input } });
  expect(server.requests.filter(r => r.rpc.method === 'tools/call')).toHaveLength(0);
}, 20_000);

it.each([
  { source: 'file', tools: undefined },
  { source: 'role without Write', tools: ['Read', 'ExitPlanMode'] },
  { source: 'role without ExitPlanMode', tools: ['Read', 'Write'] },
])('submits a $source plan with the role’s available tools and releases the lease', async ({ tools }) => {
  const root = await mkdtemp(join(tmpdir(), 'detent-native-plan-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const plan = 'Update the configuration and verify the rollout.';
  let opening = '', planningInstructions = '';
  let calls = 0;
  const baseUrl = await localModel((messages, system) => {
    if (++calls === 1) {
      opening = messages;
      planningInstructions = system;
      const file = (messages + system).match(/\/[^\s"'<>\\]*\/\.agent\/plans\/[^\s"'<>\\]+?\.md/)?.[0];
      if (file) return { type: 'tool_use', id: 'toolu_write', name: 'Write', input: { file_path: file, content: plan } };
      return { type: 'text', text: 'Missing native plan path' };
    }
    if (calls === 2) return { type: 'tool_use', id: 'toolu_submit', name: 'ExitPlanMode', input: {} };
    return { type: 'text', text: 'Unexpected continuation' };
  });
  const config = loadConfig({ EPHEMERAL_ROOT: join(root, 'turns'), AGENT_BASE_URL: baseUrl });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'Plan');
  const gitlab = { ...await bareProjects(root), createIssueNote: vi.fn(async () => ({ id: 7 })),
    updateIssueNote: vi.fn(), syncIssueStatusLabel: vi.fn(), getIssue: vi.fn(), hasApprovalPermission: vi.fn(async () => true) };
  const seed = join(root, 'seed');
  await mkdir(join(seed, 'skills', 'release'), { recursive: true });
  await writeFile(join(seed, 'skills', 'release', 'SKILL.md'), '---\nname: release\ndescription: Verify release inputs\n---\nPrivate skill body marker');
  await git(['add', 'skills'], seed, root);
  await git(['commit', '-m', 'add release skill'], seed, root);
  await git(['push', join(root, '1.git'), 'main'], seed, root);
  const runner = new ClaudeCodeRunner(config);
  const run = vi.spyOn(runner, 'run');
  const pod = new SessionOrchestrator(config, repo, gitlab, runner, tools ? {
    resolveTurnProfile: () => ({ enabledNativeTools: tools }),
  } : {});
  await pod.handleUserIntent(1, 42, { type: 'PLAN', username: 'dev', userId: 7, comment: 'Plan the rollout' });
  expect(opening).toContain('当前 Hub 工单 #42');
  expect(opening).toContain('skills/release/SKILL.md');
  expect(opening).toContain('Verify release inputs');
  expect(opening).not.toContain('Private skill body marker');
  expect(opening).toContain('Plan the rollout');
  expect(planningInstructions).toContain('下游工单的验收条件列为交接项');
  expect(run.mock.calls[0][0].controller.signal.reason).toMatchObject({ submittedPlan: plan });
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_PLAN', lockedByPod: null });
  expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ approvalType: 'PLAN', gitlabNoteId: 7 });
  expect(gitlab.updateIssueNote.mock.lastCall?.[3]).toContain(plan);
}, 20_000);

it.each([
  { name: 'AskUserQuestion', input: { metadata: { source: 'recipient:@dev' }, questions: [{ question: 'Which branch?', header: 'Branch', multiSelect: false,
    options: [{ label: 'stable (推荐)', description: 'Use the maintained branch.' }, { label: 'main', description: 'Use the development branch.' }] }] }, approvalType: 'ASK_USER',
    prompt: 'Ask which branch to use.', answer: 'stable' },
  { name: 'mcp__detent__release', input: {}, approvalType: 'TOOL_USE',
    prompt: 'Print the approved result.', answer: '/approve' },
])('suspends $name and delivers its outcome to a resumed CLI process', async ({ name, input, approvalType, prompt, answer }) => {
  const root = await mkdtemp(join(tmpdir(), 'detent-sdk-resume-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  let nextToolId: string | undefined = 'toolu_first';
  const requests: string[] = [];
  const baseUrl = await localModel(messages => {
    requests.push(messages);
    if (!nextToolId) return { type: 'text', text: 'Answer received.' };
    const id = nextToolId;
    nextToolId = undefined;
    return { type: 'tool_use', name, id, input };
  });
  const config = loadConfig({ EPHEMERAL_ROOT: join(root, 'turns'), AGENT_BASE_URL: baseUrl });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'test');
  const gitlab = { ...await bareProjects(root), createIssueNote: vi.fn().mockResolvedValue({ id: 1 }), updateIssueNote: vi.fn(),
    syncIssueStatusLabel: vi.fn(), getIssue: vi.fn(), hasApprovalPermission: vi.fn().mockResolvedValue(true) };
  const runner = new ClaudeCodeRunner(config);
  const run = vi.spyOn(runner, 'run');
  const execute = vi.fn(async () => 'release-confirmed');
  const pod = new SessionOrchestrator(config, repo, gitlab, runner, {
    tools: [{ name: 'release', description: 'Create a release', schema: {}, policy: 'write', execute }],
  });
  await pod.resumeSession(session.id, prompt, { permissionMode: 'default' });
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_TOOL', lockedByPod: null });
  const card = (await repo.getLatestPendingApproval(session.id))!;
  expect(card).toMatchObject({ approvalType, toolInput: input });
  if (approvalType === 'ASK_USER') {
    expect(card.toolInput.recipient).toEqual(['@dev']);
    const note = gitlab.createIssueNote.mock.calls.map(call => call[2]).join('\n');
    expect(note).toContain('@dev');
    expect(note).toContain('1. **stable (推荐)** — Use the maintained branch.');
  }
  expect(execute).not.toHaveBeenCalled();
  if (approvalType === 'ASK_USER') nextToolId = 'toolu_retry_question';
  await pod.handleUserIntent(1, 42, {
    type: approvalType === 'ASK_USER' ? 'PROMPT' : 'APPROVE', userId: 7, username: 'dev', comment: answer,
  });
  expect(run.mock.calls.map(([t]) => t.resume)).toEqual([false, true]);
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
  expect(await repo.getLatestApproval(session.id)).toMatchObject({ id: card.id, status: 'APPROVED' });
  expect(execute).toHaveBeenCalledTimes(approvalType === 'TOOL_USE' ? 1 : 0);
  expect(requests.at(-1)).toContain(approvalType === 'ASK_USER' ? '审批说明：stable' : 'release-confirmed');
}, 20_000);

it('honors Hub Bash deny and ask rules while running an unmatched local command in auto', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'detent-bash-rules-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const sandbox = { rootDir: root, agentHome: join(root, 'home'), workspaceRoot: join(root, 'workspace'),
    hubPermissions: { deny: ['Bash(echo denied)'], ask: ['Bash(npm test)'] } };
  await Promise.all([mkdir(sandbox.workspaceRoot), mkdir(sandbox.agentHome)]);
  const seen = new Map<string, { content: unknown; is_error?: boolean }>();
  const commands = ['echo ordinary', 'echo denied', 'npm test'];
  let calls = 0;
  const baseUrl = await localModel(messages => {
    for (const msg of JSON.parse(messages))
      for (const result of Array.isArray(msg.content) ? msg.content : [])
        if (result.tool_use_id) seen.set(result.tool_use_id, result);
    const i = calls++;
    return i < commands.length ? { type: 'tool_use', name: 'Bash', id: 'toolu_rule_' + i, input: { command: commands[i] } }
      : { type: 'text', text: 'Done.' };
  });
  const config = loadConfig({ AGENT_BASE_URL: baseUrl });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'Bash rules');
  session.permissionMode = 'default';
  session.approvalMode = 'auto';
  session.agentSessionId = randomUUID();
  const controller = new AbortController();
  const gate = new PermissionGate({ config, repo, session, controller, workspaceRoot: sandbox.workspaceRoot,
    checkpoint: async () => {}, channel: { createNote: async () => ({ id: 1 }), syncStatusLabel: async () => {} } });
  const run = new ClaudeCodeRunner(config).run({ gate, controller, session, sandbox, prompt: 'Run the local checks.',
    systemPrompt: '', resume: false, progress() {}, extensionTools: [], externalMcpServers: [] });
  const error = await run.then(() => undefined, cause => cause);
  if (process.platform === 'linux' && String(error).includes('Linux Bash 隔离探测失败')) {
    expect(calls).toBe(0);
    return;
  }
  expect(error).toMatchObject({ approval: { status: 'PENDING', toolName: 'Bash', toolInput: { command: 'npm test' } } });
  expect(JSON.stringify(seen.get('toolu_rule_0')?.content)).toContain('ordinary');
  expect(seen.get('toolu_rule_1')?.is_error).toBe(true);
}, 20_000);

it.each(['workspace', 'physical'])('applies Hub file rules to the %s worktree path in auto', async spelling => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'detent-hub-rules-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const workspaceRoot = join(root, 'workspace');
  const projects = join(workspaceRoot, 'projects');
  const worktreeRoot = process.platform === 'darwin' ? join(root, 'worktrees') : projects;
  const file = join(spelling === 'physical' ? worktreeRoot : projects, 'app/review.txt');
  const args = { file_path: file };
  const attemptedWrite = 'toolu_hub_write';
  let calls = 0;
  let blocked = false;
  const baseUrl = await localModel(messages => {
    if (++calls === 1) return { type: 'tool_use', name: 'Write', id: attemptedWrite, input: { ...args, content: 'changed' } };
    const blocks = JSON.parse(messages).flatMap((msg: { content: unknown }) => msg.content);
    blocked = blocks.some((block: { tool_use_id?: string; is_error?: boolean }) => block.tool_use_id === attemptedWrite && block.is_error);
    return { type: 'tool_use', name: 'Read', id: 'toolu_hub_read', input: args };
  });
  const config = loadConfig({ AGENT_BASE_URL: baseUrl });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'policy');
  session.permissionMode = 'default';
  session.approvalMode = 'auto';
  session.agentSessionId = randomUUID();
  const sandbox = { rootDir: root, agentHome: join(root, 'home'), workspaceRoot, worktreeRoot,
    hubPermissions: { deny: ['Edit(./projects/app/review.txt)', 'Write(./projects/app/review.txt)'], ask: ['Read(./projects/app/review.txt)'] } };
  await Promise.all([mkdir(sandbox.workspaceRoot), mkdir(sandbox.agentHome)]);
  await mkdir(join(worktreeRoot, 'app'), { recursive: true });
  if (worktreeRoot !== projects) await symlink(worktreeRoot, projects);
  await repo.upsertWorktree({ sessionId: session.id, directoryName: 'app', targetProjectId: 9, targetProjectPath: 'team/app',
    repoHttpUrl: 'https://example.test/app', branchName: 'main', baseBranch: 'main', status: 'ACTIVE', lastCommitSha: null, uncommittedDiff: null });
  await writeFile(file, 'original');
  const controller = new AbortController();
  const gate = new PermissionGate({ config, repo, session, controller, workspaceRoot, worktreeRoot,
    speakerAuthorized: true, checkpoint: async () => {},
    channel: { createNote: async () => ({ id: 1 }), syncStatusLabel: async () => {} } });
  await expect(new ClaudeCodeRunner(config).run({ gate, controller, session, sandbox, prompt: 'Review the file.',
    systemPrompt: '', resume: false, progress() {}, extensionTools: [], externalMcpServers: [] })).rejects.toMatchObject({ approval: { status: 'PENDING', toolName: 'Read' } });
  expect(blocked).toBe(true);
  expect(await readFile(file, 'utf8')).toBe('original');
  expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ toolInput: { file_path: 'projects/app/review.txt' } });
}, 20_000);

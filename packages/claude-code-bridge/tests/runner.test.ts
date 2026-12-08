import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { GitLabClient, loadConfig } from '@detent/core';
import { afterEach, expect, it, vi } from 'vitest';
import { NoteStreamer } from '../../core/src/gitlab/note-streamer.js';
import { PermissionGate } from '../../core/src/agent/permission-gate.js';
import { input, setup, toolId } from '../../core/tests/extension-fixture.js';
import { InMemoryDetentRepository } from '../../core/tests/memory-repository.js';
import { ClaudeCodeRunner } from '../src/runner.js';
import { createTurnSandbox } from './turn-sandbox.js';

// The SDK query is scripted in this suite, so it has no model HTTP peer.
vi.mock('../src/model-transport.js', () => ({ openModelTransport: async () => ({ url: 'http://model.invalid', close() {} }) }));
vi.mock('@anthropic-ai/claude-agent-sdk', async original => ({
  ...await original<typeof import('@anthropic-ai/claude-agent-sdk')>(),
  query: vi.fn(async function* () {
    yield { type: 'result', subtype: 'success', session_id: 'session', result: 'done' };
  }),
}));
afterEach(() => vi.unstubAllEnvs());

it('isolates service credentials from the SDK child, prompt, stderr and GitLab notes', async ({ onTestFinished }) => {
  const secret = 'decision-secret';
  const credentials = { GITLAB_TOKEN: 'gitlab-pat-1', GITLAB_WEBHOOK_SECRET: 'webhook-secret-2',
    AGENT_API_KEY: 'model-key-3', DETENT_SECRET_CUSTOM: 'vault-entry-4', JEV_API_KEY: secret };
  const config = loadConfig(credentials);
  const http = vi.fn<typeof fetch>(async () => Response.json({ id: 1 }));
  const gitlab = new GitLabClient(config, http);
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 2, 'test');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'detent-runner-')));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'AGENT.md'), 'Hub instructions ' + secret);
  const sandbox = { rootDir: root, workspaceRoot: root, agentHome: join(root, 'home') };
  session.permissionMode = 'default';
  const controller = new AbortController();
  const gate = new PermissionGate({ repo, session, config, gitlab, controller, workspaceRoot: root, checkpoint: vi.fn() });
  vi.mocked(query).mockImplementationOnce(({ options, prompt }) => {
    const append = 'internal instructions\n***\n\nHub instructions ***';
    expect(options?.systemPrompt).toEqual({ type: 'preset', preset: 'claude_code', append });
    expect(options?.env?.CLAUDE_CONFIG_DIR).toBe(join(sandbox.agentHome, '.agent'));
    for (const [key, value] of Object.entries(credentials)) {
      expect(options?.env).not.toHaveProperty(key);
      expect(Object.values(options!.env!)).not.toContain(value);
      expect(prompt).not.toContain(value);
    }
    options?.stderr?.('startup\nSpawning Claude Code process: --append-system-prompt ' + append +
      ' --mcp-config private-launch-arguments\r\ndiagnostic ' + secret + '\n');
    options?.stderr?.('Spawning Claude Code: private-native-arguments\nlast error');
    throw Error(secret);
  });
  for (const [key, value] of Object.entries(credentials)) vi.stubEnv(key, value);
  const progress = vi.fn();
  const turn = { gate, session, sandbox, extensionTools: [...gate.extensionTools.values()], externalMcpServers: [], controller, progress, resume: false, prompt: Object.values(credentials).join(' '), systemPrompt: 'internal instructions\n' + secret };
  await expect(new ClaudeCodeRunner(config).run(turn)).rejects.toThrow(/^startup\ndiagnostic \*\*\*\nlast error$/);
  expect(await gate.preflight('Bash', { command: 'printf ' + secret })).toMatchObject({ behavior: 'deny' });
  expect(await gate.preflight('Bash', { command: 'pwd' })).toMatchObject({ behavior: 'allow' });
  await gitlab.createIssueNote(1, 2, secret);
  await gitlab.updateIssueNote(1, 2, 3, secret);
  for (const [, init] of http.mock.calls) expect(JSON.parse(String(init?.body))).toEqual({ body: '***' });
});

it('excludes every JumpServer environment variable from the Claude SDK child environment', async () => {
  const env = { JUMPSERVER_BASE_URL: 'https://jms.test', JUMPSERVER_READONLY_ACCESS_KEY_ID: 'readonly-key-id',
    JUMPSERVER_READONLY_ACCESS_KEY_SECRET: 'readonly-key-secret', JUMPSERVER_JOB_TOKEN: 'job-bearer-token' };
  for (const [name, value] of Object.entries({ ...env, JUMPSERVER_JOB_ACCESS_KEY_SECRET: 'job-secret', JUMPSERVER_FUTURE_SETTING: 'unknown' }))
    vi.stubEnv(name, value);
  const { ctx: { config, session, controller }, gate } = await setup('plan', 'readonly');
  const sandbox = { workspaceRoot: '/workspace', rootDir: '/turn', agentHome: '/turn/home' };
  await new ClaudeCodeRunner(config).run({ gate, session, controller, sandbox, extensionTools: [...gate.extensionTools.values()], externalMcpServers: [], prompt: 'test', systemPrompt: '', progress: vi.fn(), resume: false });
  const child = vi.mocked(query).mock.lastCall![0].options!.env!;
  expect(Object.keys(child).filter(key => key.startsWith('JUMPSERVER_'))).toEqual([]);
  for (const value of [env.JUMPSERVER_JOB_TOKEN, env.JUMPSERVER_READONLY_ACCESS_KEY_SECRET, env.JUMPSERVER_READONLY_ACCESS_KEY_ID])
    expect(Object.values(child)).not.toContain(value);
});

it('records an external write after three SDK-native Bash failures', async () => {
  const { ctx, execute } = await setup('default', 'write');
  const { session, config, controller } = ctx;
  session.approvalMode = 'auto';
  await ctx.repo.acquireSessionLease(session.id, 'worker', 30);
  session.lockedByPod = 'worker';
  const sandbox = await createTurnSandbox();
  const gate = new PermissionGate({ ...ctx, workspaceRoot: sandbox.workspaceRoot, speakerAuthorized: true });
  vi.mocked(query).mockImplementationOnce(() => (async function* () {
    for (let i = 0; i < 3; i++) {
      const id = 'bash-' + i;
      yield { type: 'assistant', session_id: 'session', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } }] } };
      yield { type: 'user', session_id: 'session', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'test failed' }] } };
    }
    yield { type: 'result', session_id: 'session', subtype: 'success', result: 'done' };
  })() as ReturnType<typeof query>);
  await new ClaudeCodeRunner(config).run({ gate, session, controller, sandbox, extensionTools: [...gate.extensionTools.values()], externalMcpServers: [], prompt: 'test', systemPrompt: '', progress: vi.fn(), resume: false });
  await expect(gate.invokeExtension(toolId, input)).resolves.toBe('SAMPLE');
  expect(execute).toHaveBeenCalledOnce();
  expect(await ctx.repo.getLatestApproval(session.id)).toMatchObject({ decidedBy: 'detent:auto', dispatchState: 'COMPLETED' });
});

it('updates one board from interleaved native tasks and groups child calls by the spawning tool ID', async ({ onTestFinished }) => {
  const { ctx, gate } = await setup('default', 'readonly');
  const root = await mkdtemp(join(tmpdir(), 'detent-board-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '.claude/agents'), { recursive: true });
  await writeFile(join(root, '.claude/agents/custom.md'), '---\nname: reviewer\ndescription: Review a change\n---\nCheck the diff.');
  const writes: string[] = [];
  const board = new NoteStreamer(1000, async body => { writes.push(body); }, async () => '', ['private|key']);
  const todo = { content: 'Inspect private|key', status: 'in_progress' };
  const tool = (id: string, name: string, input: unknown, parent?: string) => ({ type: 'assistant', parent_tool_use_id: parent,
    message: { content: [{ type: 'tool_use', id, name, input }] } });
  const result = (id: string, parent?: string, error = false) => ({ type: 'user', parent_tool_use_id: parent,
    message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: error, content: error ? 'denied' : 'ok' }] } });
  const started = { type: 'system', subtype: 'task_started', task_type: 'local_agent', description: 'Review docs',
    task_id: 'task-a', tool_use_id: 'spawn-a', subagent_type: 'reviewer' };
  const finished = { type: 'system', subtype: 'task_notification', task_id: 'task-a', status: 'completed', summary: 'Docs checked' };
  vi.mocked(query).mockImplementationOnce(({ options }) => (async function* () {
    if (options?.agent !== 'reviewer' || !options.agentProgressSummaries) throw Error('Native agent selection or progress disabled');
    const events = [
      tool('todo', 'TodoWrite', { todos: [todo, { content: 'Publish', status: 'pending' }] }), result('todo'),
      { ...started, run_id: 'z-old' }, { ...started, run_id: 'a-new' },
      { ...finished, run_id: 'z-old', summary: 'Stale result' },
      { ...started, task_type: 'local_bash', subagent_type: undefined, task_id: 'shell', description: 'Background shell' },
      { ...started, task_id: 'task-b', tool_use_id: 'spawn-b', subagent_type: 'test', description: 'Check tests' },
      tool('child-a', 'Read', { file_path: 'guide.md' }, 'spawn-a'), tool('child-b', 'Grep', { pattern: 'test' }, 'spawn-b'),
      result('child-b', 'spawn-b', true), result('child-a', 'spawn-a'),
      tool('child-todo', 'TodoWrite', { todos: [{ content: 'Verify links', status: 'pending' }] }, 'spawn-a'), result('child-todo', 'spawn-a'),
      { ...started, subtype: 'task_progress', usage: { tool_uses: 3, duration_ms: 4500 }, summary: 'Checking links', last_tool_name: 'Read' },
      { ...finished, task_id: 'shell', summary: 'Shell finished' },
      { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Draft text' } } },
    ];
    for (const event of events) yield { ...event, session_id: ctx.session.agentSessionId };
    await board.flush();
    for (const event of [finished, { ...finished, task_id: 'task-b', status: 'failed', summary: 'Tests failed' },
      tool('todo2', 'TodoWrite', { todos: [{ ...todo, status: 'completed' }] }), result('todo2')])
      yield { ...event, session_id: ctx.session.agentSessionId };
    yield { type: 'result', subtype: 'success', session_id: ctx.session.agentSessionId, result: 'Final report' };
  })() as ReturnType<typeof query>);
  const final = await new ClaudeCodeRunner(ctx.config).run({
    gate, session: ctx.session, controller: ctx.controller, sandbox: { rootDir: root, workspaceRoot: root, agentHome: join(root, 'home') },
    issueLabels: ['role::reviewer'], progress: step => board.push(step), appendText: delta => board.appendText(delta),
    onSubagentUpdate: agent => board.updateSubagent(agent), onTodoUpdate: (todos, parentId) => board.updateTodos(todos, parentId),
    extensionTools: [], externalMcpServers: [], prompt: 'review', systemPrompt: '', resume: false,
  });
  const body = await board.flush(final);
  expect(writes).toHaveLength(2);
  expect(writes[0]).toMatch(/🔄 Inspect \*\*\*[\s\S]*⬜ Publish[\s\S]*🔄 reviewer[\s\S]*3 步 · 4s[\s\S]*Checking links · Read[\s\S]*Draft text/);
  expect(body).toMatch(/✅ Inspect \*\*\*[\s\S]*✅ reviewer[\s\S]*Docs checked[\s\S]*❌ test[\s\S]*Final report[\s\S]*工具调用轨迹/);
  expect(body.match(/<details><summary>🤖 [\s\S]*?<\/details>/g)).toEqual([
    expect.stringMatching(/reviewer · Review docs[\s\S]*guide\.md[\s\S]*↳ `ok`/),
    expect.stringMatching(/test · Check tests[\s\S]*Grep[\s\S]*❌ denied/),
  ]);
  expect(body).toContain('⬜ reviewer · Verify links');
  expect(body).not.toMatch(/private|Background shell|Shell finished|Publish|Draft text/);
});

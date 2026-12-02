import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { GitLabClient, loadConfig } from '@detent/core';
import { afterEach, expect, it, vi } from 'vitest';
import { PermissionGate } from '../../core/src/agent/permission-gate.js';
import { EphemeralSandbox } from '../../core/src/workspace/ephemeral-sandbox.js';
import { WorkspaceTools } from '../../core/src/workspace/mcp-tools.js';
import { input, setup, toolId } from '../../core/tests/extension-fixture.js';
import { InMemoryDetentRepository } from '../../core/tests/memory-repository.js';
import { ClaudeCodeRunner } from '../src/runner.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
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
  const tools = new WorkspaceTools(new EphemeralSandbox(config, repo, gitlab), sandbox, session.id);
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
  const turn = { gate, session, sandbox, tools, controller, progress, resume: false, prompt: Object.values(credentials).join(' '), systemPrompt: 'internal instructions\n' + secret };
  await expect(new ClaudeCodeRunner(config).run(turn)).rejects.toThrow(/^startup\ndiagnostic \*\*\*\nlast error$/);
  expect(await gate.preflight('Bash', { command: 'printf ' + secret })).toMatchObject({ behavior: 'deny' });
  const callback = vi.mocked(query).mock.lastCall![0].options!.canUseTool!;
  expect(await callback('Bash', { command: 'pwd; ls' }, { signal: turn.controller.signal, toolUseID: 'bash', requestId: 'allow-bash' })).toMatchObject({ behavior: 'allow' });
  expect(progress).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: 'Bash',
    input: '{"command":"pwd; ls"}', result: '⏳ 执行中…' }));
  await gitlab.createIssueNote(1, 2, secret);
  await gitlab.updateIssueNote(1, 2, 3, secret);
  for (const [, init] of http.mock.calls) expect(JSON.parse(String(init?.body))).toEqual({ body: '***' });
});

it('excludes every JumpServer environment variable from the Claude SDK child environment', async () => {
  const env = { JUMPSERVER_BASE_URL: 'https://jms.test', JUMPSERVER_READONLY_ACCESS_KEY_ID: 'readonly-key-id',
    JUMPSERVER_READONLY_ACCESS_KEY_SECRET: 'readonly-key-secret', JUMPSERVER_JOB_TOKEN: 'job-bearer-token' };
  for (const [name, value] of Object.entries({ ...env, JUMPSERVER_JOB_ACCESS_KEY_SECRET: 'job-secret', JUMPSERVER_FUTURE_SETTING: 'unknown' }))
    vi.stubEnv(name, value);
  const { ctx: { config, session, controller, repo, gitlab }, gate } = await setup('plan', 'readonly');
  const sandbox = { workspaceRoot: '/workspace', rootDir: '/turn', agentHome: '/turn/home' };
  const tools = new WorkspaceTools(new EphemeralSandbox(config, repo, gitlab), sandbox, session.id);
  await new ClaudeCodeRunner(config).run({ gate, session, controller, sandbox, tools, prompt: 'test', systemPrompt: '', progress: vi.fn(), resume: false });
  const child = vi.mocked(query).mock.lastCall![0].options!.env!;
  expect(Object.keys(child).filter(key => key.startsWith('JUMPSERVER_'))).toEqual([]);
  for (const value of [env.JUMPSERVER_JOB_TOKEN, env.JUMPSERVER_READONLY_ACCESS_KEY_SECRET, env.JUMPSERVER_READONLY_ACCESS_KEY_ID])
    expect(Object.values(child)).not.toContain(value);
});

it('asks before an external write after three SDK-native Bash failures', async () => {
  const { ctx, execute } = await setup('default', 'coding_auto');
  const { session, config, controller, gitlab, repo } = ctx;
  session.approvalMode = 'turbo';
  const gate = new PermissionGate({ ...ctx, speakerAuthorized: true });
  const sandbox = { workspaceRoot: '/workspace', rootDir: '/turn', agentHome: '/turn/home' };
  const tools = new WorkspaceTools(new EphemeralSandbox(config, repo, gitlab), sandbox, session.id);
  vi.mocked(query).mockImplementationOnce(() => (async function* () {
    for (let i = 0; i < 3; i++) {
      const id = 'bash-' + i;
      yield { type: 'assistant', session_id: 'session', message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'npm test' } }] } };
      yield { type: 'user', session_id: 'session', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'test failed' }] } };
    }
    yield { type: 'result', session_id: 'session', subtype: 'success', result: 'done' };
  })() as ReturnType<typeof query>);
  await new ClaudeCodeRunner(config).run({ gate, session, controller, sandbox, tools, prompt: 'test', systemPrompt: '', progress: vi.fn(), resume: false });
  await expect(gate.invokeExtension(toolId, input)).rejects.toMatchObject({ approval: { status: 'PENDING', toolName: 'example' } });
  expect(execute).not.toHaveBeenCalled();
});

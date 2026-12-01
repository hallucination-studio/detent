import { query } from '@anthropic-ai/claude-agent-sdk';
import { expect, it, vi } from 'vitest';
import { PermissionGate } from '../../core/src/agent/permission-gate.js';
import { EphemeralSandbox } from '../../core/src/workspace/ephemeral-sandbox.js';
import { WorkspaceTools } from '../../core/src/workspace/mcp-tools.js';
import { input, setup, toolId } from '../../core/tests/extension-fixture.js';
import { ClaudeCodeRunner } from '../src/runner.js';
import { turnMcpClient } from './turn-mcp-client.js';

vi.mock('@anthropic-ai/claude-agent-sdk', async (original) => {
  const sdk = await original<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...sdk,
    query: vi.fn(async function* () {
      yield { type: 'result', subtype: 'success', session_id: 'session', result: 'done' };
    }),
  };
});

it('registers only enabled extensions with the SDK and disables Bash in both layers', async () => {
  const { ctx, execute, guard } = await setup('default', 'always_approve', {
    enabledExtensionTools: ['example', 'count'], disableBash: true,
  });
  const { config, controller, session, workspaceRoot } = ctx;
  const approval = await ctx.repo.createApprovalRequest(session.id, 'TOOL_USE', 'example', input);
  await ctx.repo.resolveApprovalRequest(approval.id, 'APPROVED', 'dev');
  const gate = new PermissionGate({ ...ctx, previousDecision: (await ctx.repo.getApproval(approval.id))! });
  const sandbox = { workspaceRoot, rootDir: '/', agentHome: '/home' };
  const tools = new WorkspaceTools(new EphemeralSandbox(config, ctx.repo, ctx.gitlab), sandbox, session.id);
  const progress = vi.fn();
  vi.mocked(query).mockImplementationOnce(({ options }) => (async function* () {
    const client = turnMcpClient(options!);
    expect(await client.list()).not.toContain('other');
    expect(options!.disallowedTools).toContain('Bash');
    expect(await gate.canUseTool('Bash', { command: 'git status' })).toMatchObject({ behavior: 'deny' });
    await expect(gate.invokeExtension('mcp__detent__other', input)).rejects.toThrow('未启用');
    expect(await client.call('count', { entries: [4, 5] })).toMatchObject({ content: [{ type: 'text', text: '2' }] });
    await options!.canUseTool!(toolId, input, { signal: controller.signal, toolUseID: 'example', requestId: 'allow-example' });
    expect(await client.call('example', input)).toMatchObject({ content: [{ type: 'text', text: '"SAMPLE"' }] });
    yield { type: 'result', subtype: 'success', session_id: 'session', result: 'finished' };
  })() as ReturnType<typeof query>);
  await new ClaudeCodeRunner(config).run({
    gate, controller, session, sandbox, tools, resume: true, prompt: 'go', systemPrompt: '', progress,
  });
  expect(guard).toHaveBeenCalledExactlyOnceWith(input, expect.objectContaining({ approvalId: approval.id }));
  expect(execute).toHaveBeenCalledExactlyOnceWith(input, guard.mock.calls[0][1]);
  expect(progress.mock.calls.map(([{ name, input, result }]) => [name, input, result])).toEqual([
    ['count', '{"entries":[4,5]}', '⏳ 执行中…'], ['count', '{"entries":[4,5]}', '2'],
    ['example', '{"item":"sample"}', '⏳ 执行中…'], ['example', '{"item":"sample"}', 'SAMPLE'],
  ]);
  expect(new Set(progress.mock.calls.map(([step]) => step.id)).size).toBe(2);
});

it('correlates SDK permissions, MCP handlers, hooks and streamed errors without an inbox', async () => {
  const { ctx, execute, guard } = await setup('default', 'readonly');
  const { session, controller, config } = ctx;
  const gate = new PermissionGate({ ...ctx, workspaceRoot: process.cwd() });
  config.additionalSecrets = ['private-value'];
  const sandbox = { workspaceRoot: ctx.workspaceRoot, rootDir: '/turn', agentHome: '/home' };
  const tools = new WorkspaceTools(new EphemeralSandbox(config, ctx.repo, ctx.gitlab), sandbox, session.id);
  const progress = vi.fn();
  vi.mocked(query).mockImplementationOnce(({ options }) => (async function* () {
    const signal = { signal: controller.signal };
    const hookInput = { cwd: ctx.workspaceRoot, transcript_path: '', session_id: 'session' };
    const before = (id: string, name: string, input: unknown) => options!.hooks!.PreToolUse![0].hooks[0]({
      ...hookInput, hook_event_name: 'PreToolUse', tool_use_id: id, tool_name: name, tool_input: input,
    }, id, signal);
    const after = (id: string, name: string, input: unknown, output: unknown) => options!.hooks!.PostToolUse![0].hooks[0]({
      ...hookInput, hook_event_name: 'PostToolUse', tool_use_id: id, tool_name: name, tool_input: input, tool_response: output,
    }, id, signal);
    const file = { file_path: 'AGENT.md' };
    for (const id of ['first', 'second']) {
      await before(id, 'Read', file);
      await options!.canUseTool!('Read', file, { ...signal, toolUseID: id, requestId: 'allow-' + id });
    }
    await after('second', 'Read', file, { text: 'successful private-value' });
    const denied = { file_path: '/outside' };
    await before('denied', 'Read', denied);
    await options!.canUseTool!('Read', denied, { ...signal, toolUseID: 'denied', requestId: 'deny-read' });
    yield { type: 'assistant', session_id: 'session', message: { content: [
      { type: 'tool_use', id: 'invalid', name: 'Glob', input: { pattern: 'private-value' } },
    ] } };
    yield { type: 'user', session_id: 'session', message: { content: ['first', 'denied', 'invalid'].map(tool_use_id => ({
      type: 'tool_result', tool_use_id, is_error: true, content: 'failed private-value',
    })) } };
    const client = turnMcpClient(options!);
    for (const id of ['success', 'error', 'blocked']) {
      await before(id, toolId, input);
      if (id === 'success') {
        await client.call('example', input, id);
        await after(id, toolId, input, 'SDK private-value');
      } else {
        if (id === 'error') execute.mockRejectedValueOnce(Error('error private-value'));
        else guard.mockResolvedValueOnce({ ok: false, reason: 'denied private-value' });
        await expect(client.call('example', input, id)).rejects.toThrow('***');
      }
    }
    yield { type: 'result', subtype: 'success', session_id: 'session', result: 'finished' };
  })() as ReturnType<typeof query>);
  await new ClaudeCodeRunner(config).run({ gate, controller, session, sandbox, tools, resume: false,
    prompt: '', systemPrompt: '', progress });
  const steps = new Map(progress.mock.calls.map(([step]) => [step.id, step]));
  expect([...steps.values()].map(s => [s.id, s.name, s.result])).toEqual([
    ['first', 'Read', '❌ failed ***'], ['second', 'Read', '{"text":"successful ***"}'],
    ['denied', 'Read', '⛔ 已拦截：此模式或路径不允许文件操作'], ['invalid', 'Glob', '❌ failed ***'],
    ['success', 'example', 'SDK ***'], ['error', 'example', '❌ error ***'], ['blocked', 'example', '⛔ 已拦截：denied ***'],
  ]);
  expect(steps.get('invalid').input).toBe('{"pattern":"***"}');
  expect(progress.mock.calls[0][0]).toMatchObject({ id: 'first', result: '⏳ 执行中…' });
  expect(JSON.stringify(progress.mock.calls)).not.toContain('private-value');
});

it.each([
  { mode: 'plan', readonly: false },
  { mode: 'plan', readonly: true },
  { mode: 'default', readonly: true },
] as const)('disables Bash in the SDK and gate for $mode sessions with readonly=$readonly', async ({ mode, readonly }) => {
  const { gate, execute, ctx } = await setup(mode, 'readonly', { name: 'Reviewer', readonly });
  const { config, controller, session, workspaceRoot } = ctx;
  await gate.invokeExtension(toolId, input);
  expect(execute).toHaveBeenCalledWith(input, expect.objectContaining({ profileName: 'Reviewer' }));
  const sandbox = { workspaceRoot, rootDir: '/turn-test', agentHome: '/home' };
  const tools = new WorkspaceTools(new EphemeralSandbox(config, ctx.repo, ctx.gitlab), sandbox, session.id);
  const progress = vi.fn();
  await new ClaudeCodeRunner(config).run({ gate, controller, session, sandbox, tools, resume: false,
    prompt: 'inspect', systemPrompt: '', progress });
  const options = vi.mocked(query).mock.lastCall![0].options!;
  const command = 'git -C ' + workspaceRoot + '/projects/app status ' + workspaceRoot + ' ' + 'x'.repeat(100);
  expect(await options.canUseTool!('Bash', { command }, { signal: controller.signal, toolUseID: 'bash', requestId: 'deny-bash' })).toMatchObject({ behavior: 'deny' });
  expect(progress).toHaveBeenCalledWith(expect.objectContaining({ name: 'Bash', input: JSON.stringify({ command: 'git -C projects/app status . ' + 'x'.repeat(100) }), result: expect.stringMatching(/^⛔ 已拦截：/) }));
  expect(options).toMatchObject({
    permissionMode: readonly ? 'default' : 'plan', disallowedTools: expect.arrayContaining(readonly ? ['Edit', 'Write', 'Bash'] : ['Bash']),
  });
  for (const policy of ['coding_auto', 'always_approve'] as const) {
    const { gate } = await setup('default', policy, { readonly: true });
    expect(await gate.preflight(toolId, input)).toMatchObject({ behavior: 'deny' });
  }
  expect(await gate.preflight('Bash', { command: 'git status' })).toMatchObject({ behavior: 'deny' });
  expect(await gate.preflight('Bash', { command: 'npm test' })).toMatchObject({ behavior: 'deny' });
});

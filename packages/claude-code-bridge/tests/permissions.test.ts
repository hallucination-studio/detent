import { expect, it, vi } from 'vitest';
import { ColdHold, type ApprovalMode, type DecisionClient } from '@detent/core';
import { PermissionGate } from '../../core/src/agent/permission-gate.js';
import { input, setup, toolId } from '../../core/tests/extension-fixture.js';
import { TurnPermissions } from '../src/permissions.js';

const safe = { risk_class: { type: 'choice', choice: 'safe_reversible' },
  safe_to_auto_approve: { type: 'noul', noul: 1 }, impact: { type: 'score', score: 1 } } as const;

async function turn(mode: ApprovalMode, decide?: DecisionClient['decide'], ask?: string[]) {
  const { ctx } = await setup('default', 'write');
  ctx.session.approvalMode = mode;
  ctx.config.jevTimeoutMs = 50;
  const gate = new PermissionGate({ ...ctx, speakerAuthorized: true,
    decisionClient: decide && { provider: 'custom', threshold: 0.9, decide } });
  const permissions = new TurnPermissions({ ...ctx, gate, prompt: '', systemPrompt: '', resume: false,
    progress() {}, externalMcpServers: [], sandbox: { rootDir: '/turn', agentHome: '/turn/home', workspaceRoot: ctx.workspaceRoot, hubPermissions: { ask } } }, [], async () => []);
  const options = { signal: ctx.controller.signal, toolUseID: 'id', requestId: 'request' };
  const event = { session_id: ctx.session.id, transcript_path: '', cwd: ctx.workspaceRoot };
  return { gate, permissions, ctx, options,
    before: (name: string, args: object, id = 'id') => permissions.before({ ...event, hook_event_name: 'PreToolUse', tool_use_id: id, tool_name: name, tool_input: args }, id, options),
    request: (name: string, args: object) => permissions.permissionRequest({ ...event, hook_event_name: 'PermissionRequest', tool_name: name, tool_input: args }, 'id', options),
  };
}

it.each(['auto', 'turbo'] as const)('shares one %s grant between concurrent SDK prompts and consumes it on the matching MCP invocation', async mode => {
  const decide = vi.fn(async () => safe);
  const { gate, permissions, ctx, options, before, request } = await turn(mode, decide);
  await before(toolId, input);
  expect(permissions.takeGrant('absent', toolId, input)).toMatchObject({ behavior: 'deny' });
  await before(toolId, input, 'second');
  const [hook, callback] = await Promise.all([request(toolId, input), permissions.canUseTool(toolId, input, options)]);
  expect(hook).toEqual({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } });
  expect(callback?.behavior).toBe('allow');
  expect(permissions.takeGrant('second', toolId, input)).toMatchObject({ behavior: 'deny' });
  expect(permissions.takeGrant('id', toolId, { item: 'changed' })).toMatchObject({ behavior: 'deny' });
  await expect(gate.invokeExtension(toolId, input, permissions.takeGrant('id', toolId, input))).resolves.toBe('SAMPLE');
  expect(permissions.takeGrant('id', toolId, input)).toMatchObject({ behavior: 'deny' });
  expect(await ctx.repo.getLatestApproval(ctx.session.id)).toMatchObject({ toolName: 'example', status: 'APPROVED', decidedBy: 'detent:' + mode });
  expect(decide).toHaveBeenCalledTimes(mode === 'auto' ? 1 : 0);
});

it.each(['absent', 'unsafe', 'timeout', 'ask'] as const)('opens a human card when automatic approval is %s', async scenario => {
  const decide = vi.fn(async () => scenario === 'timeout' ? new Promise<never>(() => {}) : { ...safe, impact: { type: 'score' as const, score: 3 } });
  const { ctx, permissions, options, before, request } = await turn(scenario === 'ask' ? 'ask' : 'auto', scenario === 'absent' ? undefined : decide);
  const args = { command: scenario === 'ask' ? 'npm run build' : 'npm run custom' };
  await before('Bash', args);
  const hook = request('Bash', args);
  await expect(permissions.canUseTool('Bash', args, options)).rejects.toBeInstanceOf(ColdHold);
  expect(await hook).toEqual({});
  expect(await ctx.repo.getLatestPendingApproval(ctx.session.id)).toMatchObject({ toolName: 'Bash', toolInput: args });
  expect(decide).toHaveBeenCalledTimes(scenario === 'unsafe' || scenario === 'timeout' ? 1 : 0);
});

it('keeps Hub ask rules and root shell prompts human in turbo', async () => {
  const { before, request, permissions, options, ctx } = await turn('turbo', undefined, ['Bash(npm test)']);
  const args = { command: 'npm test' };
  await before('Bash', args);
  expect(await request('Bash', args)).toEqual({});
  await expect(permissions.canUseTool('Bash', args, { ...options, matchedAskRule: { source: 'projectSettings', toolName: 'Bash', ruleContent: 'npm test' } })).rejects.toBeInstanceOf(ColdHold);
  expect(await ctx.repo.getLatestPendingApproval(ctx.session.id)).toMatchObject({ toolInput: args });

  const root = await turn('turbo');
  for (const [i, command] of ['rm -rf build', 'sudo /sbin/mkfs.ext4 disk', 'dd if=input of=output', 'shutdown now', 'reboot',
    'kill -TERM 100', 'pkill worker', 'systemctl --user restart worker', 'service nginx reload', 'kubectl -n dev rollout restart deploy/app',
    'helm --namespace dev rollback app', 'psql -c "TRUNCATE orders"'].entries()) {
    expect(await root.before('Bash', { command }, String(i))).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask' } });
  }
  const destructive = { command: 'npm test && kubectl delete pod sample' };
  await root.before('Bash', destructive);
  expect(await root.request('Bash', destructive)).toEqual({});
  await expect(root.permissions.canUseTool('Bash', destructive, root.options)).rejects.toBeInstanceOf(ColdHold);
  const [summary, details] = root.ctx.gitlab.createIssueNote.mock.lastCall![2].split('<details><summary>调用参数</summary>');
  expect(summary).toContain('[高危命令]');
  expect(summary).toContain(destructive.command);
  expect(summary).toContain('命中高危操作 delete');
  expect(details).toContain('"command"');
  expect(await root.ctx.repo.getLatestPendingApproval(root.ctx.session.id)).toMatchObject({ toolInput: destructive });
});

it('defers a conditional readonly MCP grant to SDK rule resolution when the Hub has ask rules', async () => {
  const { before, ctx, gate, permissions, options } = await turn('turbo', undefined, [toolId]);
  const tool = gate.extensionTools.get(toolId)!;
  tool.policy = 'by_input';
  tool.guard = async () => ({ ok: true, policy: 'readonly' });
  expect(permissions.allow).not.toContain(toolId);
  expect(await before(toolId, input)).toEqual({});
  await expect(permissions.canUseTool(toolId, input, { ...options, matchedAskRule: { source: 'projectSettings', toolName: toolId } }))
    .rejects.toBeInstanceOf(ColdHold);
  expect(await ctx.repo.getLatestPendingApproval(ctx.session.id)).toMatchObject({ toolName: 'example' });
});

it('denies an out-of-workspace file edit, unsandboxed Bash and credential-bearing input before a turbo request', async () => {
  const { before, ctx } = await turn('turbo');
  for (const [name, args] of [
    ['MultiEdit', { file_path: '../inaccessible' }], ['Write', { file_path: '.claude/settings.json' }],
    ['Bash', { command: 'ls', dangerouslyDisableSandbox: true }], [toolId, { item: ctx.config.gitlabToken }],
  ] as const) {
    expect(await before(name, args, name)).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
  }
  expect(await ctx.repo.getLatestApproval(ctx.session.id)).toBeNull();
});

it.each(['python -c "print(1)"', 'python3 -c "print(1)"', 'node -e "1"', 'ruby -e "1"', 'perl -e "1"',
  'env /bin/sh -c pwd', 'bash -lc pwd', 'eval "$next"', 'printf x | xargs echo', 'find . -exec echo {} +',
  'node ./worker.js', '. ./task.sh', './task.sh', 'p{wd,}', '${PROGRAM}', '$(printf pwd)', '`printf pwd`',
  'true && /bin/p?d', 'env /bin/p[w]d', 'command /bin/p*d'])('requires human approval for indirect execution through %s', async command => {
  const { gate, ctx } = await turn('turbo');
  await expect(gate.canUseTool('Bash', { command })).rejects.toBeInstanceOf(ColdHold);
  expect(await ctx.repo.getLatestPendingApproval(ctx.session.id)).toMatchObject({ toolName: 'Bash', toolInput: { command } });
});

it('enforces the shared write budget, speaker, profile and failure breaker for non-baseline Bash', async () => {
  const { ctx } = await setup('default', 'write');
  ctx.session.approvalMode = 'turbo';
  ctx.config.autoWriteLimit = 1;
  const command = { command: 'git restore .' };
  for (const options of [{ speakerAuthorized: false }, { speakerAuthorized: true, profile: { requiresHumanApproval: () => true } }]) {
    const gate = new PermissionGate({ ...ctx, ...options, controller: new AbortController() });
    await expect(gate.canUseTool('Bash', command)).rejects.toBeInstanceOf(ColdHold);
  }
  const gate = new PermissionGate({ ...ctx, speakerAuthorized: true });
  expect(await gate.canUseTool('Bash', command)).toMatchObject({ behavior: 'allow' });
  await expect(gate.canUseTool(toolId, input)).rejects.toBeInstanceOf(ColdHold);
  const failed = new PermissionGate({ ...ctx, controller: new AbortController(), speakerAuthorized: true });
  for (let i = 0; i < 3; i++) failed.recordToolResult('Bash', true);
  await expect(failed.canUseTool('Bash', command)).rejects.toBeInstanceOf(ColdHold);
});

it('discards a matching resumed Bash grant when the SDK blocks its path', async () => {
  const { ctx } = await setup('default', 'write');
  ctx.session.approvalMode = 'ask';
  const args = { command: 'git add file', description: 'stage change' };
  const gate = new PermissionGate({ ...ctx, nativeGrant: { name: 'Bash', input: args } });
  const permissions = new TurnPermissions({ ...ctx, gate, prompt: '', systemPrompt: '', resume: true,
    progress() {}, externalMcpServers: [], sandbox: { rootDir: '/turn', agentHome: '/home', workspaceRoot: ctx.workspaceRoot } }, [], async () => []);
  const options = { signal: ctx.controller.signal, toolUseID: 'one', requestId: 'r' };
  const before = (id: string) => permissions.before({ hook_event_name: 'PreToolUse', session_id: ctx.session.id,
    transcript_path: '', cwd: ctx.workspaceRoot, tool_use_id: id, tool_name: 'Bash', tool_input: args }, id, options);
  await before('one');
  expect(await permissions.canUseTool('Bash', args, { ...options, blockedPath: '/workspace/.git' })).toMatchObject({ behavior: 'deny' });
  expect(await ctx.repo.getLatestPendingApproval(ctx.session.id)).toBeNull();
  await before('two');
  await expect(permissions.canUseTool('Bash', args, { ...options, toolUseID: 'two' })).rejects.toBeInstanceOf(ColdHold);
});

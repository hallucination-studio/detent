import { createGitLabApiTool } from '../src/workspace/gitlab-api-tool.js';
import { expect, it, vi } from 'vitest';
import { PermissionGate, ColdHold } from '../src/agent/permission-gate.js';
import { createDetentApp, GitLabClient, loadConfig, SessionBusy } from '../src/index.js';
import * as mysql from '../src/db/mysql.js';
import { input, setup, toolId } from './extension-fixture.js';

it.each([
  ['plan', 'readonly', true], ['default', 'readonly', true],
  ['plan', 'write', false],
  ['plan', 'workspace', false],
] as const)('enforces %s / %s at invocation', async (mode, policy, allowed) => {
  const { gate, execute, ctx, guard } = await setup(mode, policy);
  const invoked = gate.invokeExtension(toolId, input);
  if (allowed) {
    await expect(invoked).resolves.toBe('SAMPLE');
    expect(guard).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledWith(input, {
      session: ctx.session, repo: ctx.repo, workspaceRoot: ctx.workspaceRoot, permissionMode: mode, signal: ctx.controller.signal,
    });
  } else {
    await expect(invoked).rejects.toThrow('ExitPlanMode');
    expect(execute).not.toHaveBeenCalled();
  }
  expect(ctx.gitlab.createIssueNote).not.toHaveBeenCalled();
});

it('enforces readonly guards on direct permission checks and invocation', async () => {
  const { gate, guard, execute } = await setup('plan', 'readonly');
  guard.mockResolvedValue({ ok: false, reason: 'ineligible' });
  const denied = { behavior: 'deny', message: 'ineligible' };
  expect(await gate.preflight(toolId, input)).toEqual(denied);
  expect(await gate.canUseTool(toolId, input)).toEqual(denied);
  await expect(gate.invokeExtension(toolId, input)).rejects.toThrow('ineligible');
  expect(guard).toHaveBeenCalledTimes(3);
  expect(execute).not.toHaveBeenCalled();
});

it('blocks before creating an approval and before a previously approved operation executes', async () => {
  const { gate, guard, execute, ctx } = await setup('default', 'write');
  guard.mockResolvedValueOnce({ ok: false, reason: 'ineligible' });
  await expect(gate.invokeExtension(toolId, input)).rejects.toThrow('ineligible');
  expect(ctx.gitlab.createIssueNote).not.toHaveBeenCalled();
  expect(await ctx.repo.getLatestApproval(ctx.session.id)).toBeNull();

  await expect(gate.invokeExtension(toolId, input)).rejects.toBeInstanceOf(ColdHold);
  const approval = (await ctx.repo.getApprovalByNoteId(ctx.session.id, 20))!;
  expect(ctx.gitlab.createIssueNote).toHaveBeenCalledWith(1, 42, expect.stringContaining('https://oauth2:***@git/sample'));
  expect(ctx.checkpoint).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
  guard.mockResolvedValue({ ok: false, reason: 'state changed' });
  await ctx.repo.resolveApprovalRequest(approval.id, 'APPROVED', 'dev');
  const resumed = new PermissionGate({ ...ctx, controller: new AbortController() });
  await expect(resumed.executeApproved((await ctx.repo.getApproval(approval.id))!)).rejects.toThrow('state changed');
  expect(guard).toHaveBeenCalledTimes(3);
  expect(execute).not.toHaveBeenCalled();
});

it('expires a request if its custom card fails to render', async () => {
  const { gate, ctx, execute } = await setup('default', 'write');
  ctx.extensionTools[0].describeApproval = () => { throw Error('card unavailable'); };
  await expect(gate.invokeExtension(toolId, input)).rejects.toThrow('card unavailable');
  expect(await ctx.repo.getLatestApproval(ctx.session.id)).toMatchObject({ status: 'EXPIRED' });
  expect(ctx.gitlab.createIssueNote).not.toHaveBeenCalled();
  expect(execute).not.toHaveBeenCalled();
});

it('accepts extension webhooks while work is pending and retries busy handlers in queue order', async () => {
  const schemaInit = vi.spyOn(mysql, 'initMySqlSchema').mockResolvedValue();
  const identity = vi.spyOn(GitLabClient.prototype, 'initBotIdentity').mockResolvedValue();
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const attempts: string[] = [];
  const handle = vi.fn(async () => {
    attempts.push('first');
    await hold;
    if (attempts.length === 1) throw new SessionBusy();
  });
  const app = createDetentApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), {
    runner: { run: vi.fn() },
    matchWebhookEvent(event) {
      if (event.object_kind !== 'sample') return null;
      return { key: 'sample/42', handle: event.value === 'first' ? handle : async () => { attempts.push('second'); } };
    },
  });
  const post = (id: string, value: string) => app.inject({
    method: 'POST', url: '/webhooks/gitlab',
    headers: { 'x-gitlab-token': 'test', 'idempotency-key': id }, payload: { object_kind: 'sample', value },
  });
  try {
    expect((await post('1', 'first')).statusCode).toBe(202);
    expect((await post('1', 'first')).statusCode).toBe(202);
    expect((await post('2', 'second')).statusCode).toBe(202);
    expect(attempts).toEqual(['first']);
    release();
    await vi.waitFor(() => expect(attempts).toEqual(['first', 'first', 'second']));
    expect((await post('1', 'first')).statusCode).toBe(202);
  } finally {
    release();
    await app.close();
    schemaInit.mockRestore();
    identity.mockRestore();
  }
  expect(handle).toHaveBeenCalledTimes(2);
});

it('starts the extension after schema and identity initialization and awaits its cleanup on close', async () => {
  const events: string[] = [];
  const schema = vi.spyOn(mysql, 'initMySqlSchema').mockImplementation(async () => { events.push('schema'); });
  const identity = vi.spyOn(GitLabClient.prototype, 'initBotIdentity').mockImplementation(async () => { events.push('identity'); });
  const app = createDetentApp(loadConfig({ GITLAB_WEBHOOK_SECRET: 'test' }), {
    runner: { run: vi.fn() },
    async onInitSchema() { events.push('extension schema'); },
    async onReady({ orchestrator, repo, gitlab, report }) {
      expect(orchestrator.repo).toBe(repo);
      expect(orchestrator.gitlab).toBe(gitlab);
      expect(report).toBeTypeOf('function');
      events.push('ready');
      return async () => {
        await Promise.resolve();
        events.push('stopped');
      };
    },
  });
  try {
    await app.ready();
    expect(events).toEqual(['schema', 'extension schema', 'identity', 'ready']);
  } finally {
    await app.close();
    schema.mockRestore();
    identity.mockRestore();
  }
  expect(events.at(-1)).toBe('stopped');
});

it.each([
  ['ask', 'safe_reversible', 1, 0, false],
  ['turbo', 'needs_human', 0, 3, true],
  ['auto', 'safe_reversible', 0.9, 1.2, true],
  ['auto', 'safe_reversible', 0.89, 1.2, false],
  ['auto', 'safe_reversible', 1, 1.21, false],
  ['auto', 'destructive', 1, 0, false],
  ['auto', 'timeout', 1, 0, false],
] as const)('routes %s writes with verdict %s / %s / %s', async (mode, choice, noul, score, allow) => {
  const { ctx, execute } = await setup('default', 'write');
  ctx.session.approvalMode = mode;
  const decide = vi.fn(async () => {
    if (choice === 'timeout') throw Error('decision timed out');
    return { risk_class: { type: 'choice' as const, choice }, safe_to_auto_approve: { type: 'noul' as const, noul },
      impact: { type: 'score' as const, score } };
  });
  const gate = new PermissionGate({ ...ctx, speakerAuthorized: true, decisionClient: { provider: 'custom', threshold: 0.9, decide } });
  const pending = allow ? await ctx.repo.createApprovalRequest(ctx.session.id, 'ASK_USER', 'AskUserQuestion', {}) : undefined;
  const call = gate.invokeExtension(toolId, input);
  if (allow) {
    await expect(call).resolves.toBe('SAMPLE');
    expect((await ctx.repo.getLatestPendingApproval(ctx.session.id))?.id).toBe(pending!.id);
    const audit = await ctx.repo.getLatestApproval(ctx.session.id);
    expect(audit).toMatchObject({ status: 'APPROVED', decidedBy: 'detent:' + mode, gitlabNoteId: null });
    expect(execute.mock.calls[0]).toContainEqual(expect.objectContaining({ approvalId: audit!.id }));
  } else {
    await expect(call).rejects.toBeInstanceOf(ColdHold);
    expect(await ctx.repo.getLatestPendingApproval(ctx.session.id)).toMatchObject({ toolName: 'example', gitlabNoteId: 20 });
    expect(execute).not.toHaveBeenCalled();
  }
  expect(decide).toHaveBeenCalledTimes(mode === 'auto' ? 1 : 0);
});

it.each(['speaker', 'capability', 'tool'] as const)('keeps %s protected even in turbo', async pin => {
  const { ctx, execute } = await setup('default', 'write');
  ctx.session.approvalMode = 'turbo';
  const gate = new PermissionGate({ ...ctx, speakerAuthorized: pin !== 'speaker',
    ...(pin === 'tool' && { extensionTools: ctx.extensionTools.map(tool => ({ ...tool, approverTier: 'prod' })) }),
    ...(pin === 'capability' && { extensionTools: [], capabilities: [{ enabled: true, name: 'target', approverTier: 'prod', tools: ctx.extensionTools }] }),
  });
  await expect(gate.invokeExtension(toolId, input)).rejects.toBeInstanceOf(ColdHold);
  expect(execute).not.toHaveBeenCalled();
});

it.each(['limit', 'failures'])('requires a human after exhausting the turn %s', async scenario => {
  const { ctx, execute } = await setup('default', 'write');
  ctx.session.approvalMode = 'turbo';
  const gate = new PermissionGate({ ...ctx, config: { ...ctx.config, autoWriteLimit: scenario === 'limit' ? 2 : 6 }, speakerAuthorized: true });
  if (scenario === 'limit') {
    await Promise.all([gate.invokeExtension(toolId, input), gate.invokeExtension(toolId, input)]);
  } else {
    execute.mockRejectedValue(Error('target unavailable'));
    for (let i = 0; i < 3; i++) await expect(gate.invokeExtension(toolId, input)).rejects.toThrow('target unavailable');
  }
  await expect(gate.invokeExtension('mcp__detent__other', input)).rejects.toBeInstanceOf(ColdHold);
  expect(await ctx.repo.getLatestPendingApproval(ctx.session.id)).toMatchObject({ toolName: 'other' });
});

it.each([{ environment: ['production'] }, { target_environment: ' PROd ' }, { approver_tier: 'prod' }])(
  'requires a human for nested production targets on a standard MCP server', async target => {
    const { ctx } = await setup('default', 'write');
    ctx.session.approvalMode = 'turbo';
    const gate = new PermissionGate({ ...ctx, speakerAuthorized: true, capabilities: [{
      name: 'remote', enabled: true, tools: [], mcpServer: { name: 'remote', type: 'http', url: 'https://remote.test' },
    }] });
    const args = { deploy: [target] };
    await expect(gate.canUseTool('mcp__remote__apply', args)).rejects.toBeInstanceOf(ColdHold);
    expect(await ctx.repo.getLatestPendingApproval(ctx.session.id)).toMatchObject({ toolInput: args });
  });

it('routes GitLab reads, ordinary collaboration and administrative writes through the same turbo gate', async () => {
  const { ctx } = await setup('default', 'write');
  ctx.session.approvalMode = 'turbo';
  const client = new GitLabClient(ctx.config, async (url, init) => {
    if (String(url).endsWith('/namespaces/91')) return Response.json({ full_path: 'platform/services' });
    if (String(url).endsWith('/groups/91/members/all/42')) return Response.json({ access_level: 40 });
    return Response.json({ method: init?.method });
  });
  vi.spyOn(client, 'getProject').mockResolvedValue({ id: 439, path_with_namespace: 'ai-ops/hub', default_branch: 'main', http_url_to_repo: '' });
  vi.spyOn(client, 'hasApprovalPermission').mockImplementation(async project => project !== 99);
  const api = createGitLabApiTool(client, () => [42]);
  const gate = () => new PermissionGate({ ...ctx, controller: new AbortController(), speakerAuthorized: true, extensionTools: [api] });
  const invoke = (input: Record<string, unknown>) => gate().invokeExtension('mcp__detent__detent_gitlab_api', input);
  ctx.session.permissionMode = 'plan';
  expect(await invoke({ method: 'GET', path: '/api/v4/projects/1' })).toEqual({ method: 'GET' });
  await expect(invoke({ method: 'GET', path: '/api/v4/projects/99/issues' })).rejects.toThrow('访问权限');
  const note = { method: 'POST', path: '/api/v4/projects/2/issues/1/notes', body: { body: 'reviewed' } };
  await expect(invoke(note)).rejects.toThrow('ExitPlanMode');
  ctx.session.permissionMode = 'default';
  const current = '/api/v4/projects/1/issues/42';
  for (const write of [
    { method: 'PUT', path: '/api/v4/projects/1/repository/files/users.json' },
    { method: 'DELETE', path: '/api/v4/projects/2/repository/files/.claude%2Fsettings.json' },
    { method: 'POST', path: '/api/v4/projects/1/repository/commits', body: { actions: [{ action: 'move', previous_path: 'workflows/release.json', file_path: 'old.json' }] } },
  ]) await expect(invoke(write)).rejects.toThrow('禁止通过 GitLab API 直接写入治理文件');
  for (const write of [{ method: 'DELETE', path: current }, { ...note, path: current + '/notes' }])
    await expect(invoke(write)).rejects.toThrow('回复当前工单请直接输出文本，勿调用 API 发评论');
  expect(await invoke(note)).toEqual({ method: 'POST' });
  await expect(invoke({ method: 'POST', path: '/api/v4/projects/439/hooks', body: { url: '$detent_webhook' }, reason: '接收工单事件' })).rejects.toBeInstanceOf(ColdHold);
  const [summary, details] = ctx.gitlab.createIssueNote.mock.lastCall![2].split('<details><summary>调用参数</summary>');
  expect(summary).toContain('为 ai-ops/hub 配置 Detent 托管事件回调');
  expect(summary).toContain('接收工单事件');
  expect(summary).not.toContain('439');
  expect(details).toContain('/api/v4/projects/439/hooks');
  for (const [suffix, intent] of [['hooks', '事件回调'], ['members', '成员权限'], ['deploy_keys', '部署密钥'],
    ['access_tokens', '项目访问令牌'], ['protected_branches', '分支保护规则'], ['repository/commits', 'repository/commits'],
    ['merge_requests/1/merge', 'merge_requests/1/merge']]) {
    await expect(invoke({ method: 'PUT', path: '/api/v4/projects/1/' + suffix, body: {} })).rejects.toBeInstanceOf(ColdHold);
    const summary = ctx.gitlab.createIssueNote.mock.lastCall![2].split('<details>')[0];
    expect(summary).toContain(intent);
    expect(summary).toContain('ai-ops/hub');
  }
  await expect(invoke({ method: 'POST', path: '/api/v4/projects', body: { namespace_id: 91, name: 'web' } })).rejects.toBeInstanceOf(ColdHold);
  expect(ctx.gitlab.createIssueNote.mock.lastCall![2].split('<details>')[0]).toContain('在 platform/services 创建 GitLab 仓库 web');
});

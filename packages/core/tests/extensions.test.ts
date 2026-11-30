import { expect, it, vi } from 'vitest';
import { PermissionGate, ColdHold } from '../src/agent/permission-gate.js';
import { createDetentApp, GitLabClient, loadConfig, SessionBusy } from '../src/index.js';
import * as mysql from '../src/db/mysql.js';
import { input, setup, toolId } from './extension-fixture.js';

it.each([
  ['plan', 'readonly', true], ['default', 'readonly', true],
  ['plan', 'coding_auto', false], ['default', 'coding_auto', true],
  ['plan', 'always_approve', false],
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
    await expect(invoked).rejects.toThrow('detent_submit_plan');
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
  const { gate, guard, execute, ctx } = await setup('default', 'always_approve');
  guard.mockResolvedValueOnce({ ok: false, reason: 'ineligible' });
  await expect(gate.invokeExtension(toolId, input)).rejects.toThrow('ineligible');
  expect(ctx.gitlab.createIssueNote).not.toHaveBeenCalled();
  expect(await ctx.repo.getLatestApproval(ctx.session.id)).toBeNull();

  await expect(gate.invokeExtension(toolId, input)).rejects.toBeInstanceOf(ColdHold);
  const approval = (await ctx.repo.getApprovalByNoteId(ctx.session.id, 20))!;
  expect(ctx.gitlab.createIssueNote).toHaveBeenCalledWith(1, 42, approval.id + ' / sample / https://oauth2:***@git/sample');
  expect(ctx.checkpoint).toHaveBeenCalledOnce();
  expect(execute).not.toHaveBeenCalled();
  guard.mockResolvedValue({ ok: false, reason: 'state changed' });
  await ctx.repo.resolveApprovalRequest(approval.id, 'APPROVED', 'dev');
  const replay = new PermissionGate({ ...ctx, controller: new AbortController(), previousDecision: (await ctx.repo.getApproval(approval.id))! });
  await expect(replay.invokeExtension(toolId, input)).rejects.toThrow('state changed');
  expect(guard).toHaveBeenCalledTimes(3);
  expect(execute).not.toHaveBeenCalled();
});

it('replays a cold approval for matching input only and consumes it once', async () => {
  const { ctx, execute, guard } = await setup('acceptEdits', 'always_approve');
  const row = await ctx.repo.createApprovalRequest(ctx.session.id, 'TOOL_USE', 'example', input);
  await ctx.repo.resolveApprovalRequest(row.id, 'APPROVED', 'dev');
  const replay = async () => new PermissionGate({
    ...ctx, controller: new AbortController(), previousDecision: (await ctx.repo.getApproval(row.id))!,
  });
  await expect((await replay()).invokeExtension(toolId, { item: 'changed' })).rejects.toBeInstanceOf(ColdHold);
  expect(execute).not.toHaveBeenCalled();
  const gate = await replay();
  await expect(gate.invokeExtension(toolId, input)).resolves.toBe('SAMPLE');
  expect(guard).toHaveBeenCalledTimes(2);
  expect(guard).toHaveBeenLastCalledWith(input, expect.objectContaining({ approvalId: row.id }));
  expect(execute).toHaveBeenCalledWith(input, expect.objectContaining({ approvalId: row.id }));
  expect(ctx.gitlab.createIssueNote).toHaveBeenCalledOnce();
  ctx.gitlab.createIssueNote.mockClear();
  await expect(gate.invokeExtension(toolId, input)).rejects.toBeInstanceOf(ColdHold);
  expect(ctx.gitlab.createIssueNote).toHaveBeenCalledOnce();
  expect(execute).toHaveBeenCalledOnce();
});

it('expires a request if its custom card fails to render', async () => {
  const { gate, ctx, execute } = await setup('default', 'always_approve');
  ctx.extensionTools[0].renderApprovalCard = () => { throw Error('card unavailable'); };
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

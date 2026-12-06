import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { InteractionGateway } from '../src/orchestrator/interaction-gateway.js';
import type { InteractionAction, InteractionEvent, TurnProfileResolver } from '../src/extensions.js';
import { defineExtensionTool, GitLabClient, loadConfig, SessionOrchestrator, type DetentExtensionTool } from '../src/index.js';
import type { AgentRunner } from '../src/agent/runner.js';
import { bareProjects } from './bare-projects.js';
import { InMemoryDetentRepository } from './memory-repository.js';

const input = { target: 'org/app' };
const vote = { type: 'APPROVE', username: 'owner', userId: 7, targetNoteId: 10 } as const;
const secret = 'fixture-private-value';

async function fixture(mode: 'handoff' | 'resume', profile?: TurnProfileResolver) {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-direct-'));
  const config = loadConfig({ DETENT_SECRET_API: secret, EPHEMERAL_ROOT: path.join(root, 'turns') });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 2, 'apply');
  const gitlab = { ...await bareProjects(root), getIssue: vi.fn(), getRepositoryFile: vi.fn<(_project: number, file: string) => Promise<string | null>>().mockResolvedValue(null), hasApprovalPermission: vi.fn(async () => true),
    getIssueNote: vi.fn(async () => ({ id: 10, body: 'original ' + secret })), updateIssueNote: vi.fn(),
    syncIssueStatusLabel: vi.fn(), createIssueNote: vi.fn(async () => ({ id: 11 })) };
  const guard = vi.fn<NonNullable<DetentExtensionTool['guard']>>().mockResolvedValue({ ok: true });
  const execute = vi.fn<DetentExtensionTool['execute']>().mockResolvedValue({ job: 123, detail: secret });
  const tool = defineExtensionTool({ name: 'apply', description: '应用配置', schema: { target: z.string() },
    policy: 'write', directExecuteOnApproval: mode, guard, execute });
  const canApprove = vi.fn(async () => true);
  const run = vi.fn<AgentRunner['run']>().mockResolvedValue('verified');
  const events: InteractionEvent[] = [];
  const members = [{ id: 7, username: 'owner' }, { id: 12, username: 'former' }, { id: 15, username: 'service', bot: true }];
  const gateway: InteractionGateway = new InteractionGateway(config, repo, { onEvent(event) { events.push(event); } }, {
    gitlab: { findHumanUser: async name => members.find(m => m.username === name), isBotUser: () => false },
    sessionVote: (s, intent, row) => app.voteOnApproval(s, intent, row),
  });
  onTestFinished(async () => {
    await gateway.drain();
    await rm(root, { recursive: true, force: true });
  });
  const app = new SessionOrchestrator(config, repo, gitlab, { run }, {
    capabilities: [{ name: 'operations', enabled: true, tools: [tool] }],
    resolveTurnProfile: profile ?? (() => ({ enabledExtensionTools: ['apply'], canApprove })),
  }, undefined, gateway);
  async function pending(args: Record<string, unknown> = input, type: 'TOOL_USE' | 'PLAN' = 'TOOL_USE') {
    const plan = type === 'PLAN';
    const row = await repo.createApprovalRequest(session.id, type, plan ? 'Plan' : 'apply', args);
    await repo.updateApprovalNoteId(row.id, vote.targetNoteId);
    await repo.updateSessionState(session.id, { permissionMode: plan ? 'plan' : 'default', status: plan ? 'WAITING_PLAN' : 'WAITING_TOOL' });
    return row;
  }
  const approve = () => app.handleUserIntent(1, 2, vote);
  return { repo, session, gitlab, tool, guard, execute, canApprove, run, app, pending, approve, events, gateway };
}

it('publishes a cold approval while its notification channel is busy and delivers resolution in order', async () => {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 2, 'Approval notification');
  await repo.acquireSessionLease(session.id, 'publisher', 60);
  session.lockedByPod = 'publisher';
  const events: string[] = [];
  let finishNotification!: () => void;
  const pending = new Promise<void>(resolve => { finishNotification = resolve; });
  const gateway = new InteractionGateway(loadConfig({}), repo, { async onEvent(event) {
    if (event.type === 'interaction.opened') await pending;
    events.push(event.type);
  } });
  const channel = { createNote: async () => ({ id: 12 }) };
  const row = await gateway.openInteraction(session, 'TOOL_USE', 'apply', input, channel, () => ({ title: 'Apply change' }), { notifyInBackground: true });
  expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ gitlabNoteId: 12 });
  const resolved = gateway.decide(row, { status: 'rejected', source: 'GitLab', actorUsername: 'owner', comment: 'stop' }, channel, { sessionId: session.id, owner: 'publisher', userId: 7 });
  expect(events).toEqual([]);
  finishNotification();
  expect(await resolved).toBe(true);
  await gateway.drain();
  expect(events).toEqual(['interaction.opened', 'interaction.resolved']);
});

it('submits a handoff once across concurrent votes and resumes only for the early callback', async () => {
  const f = await fixture('handoff');
  const row = await f.pending();
  f.execute.mockImplementationOnce(async () => {
    await f.app.deliverSystemEvent(f.session.id, 'end:123', 'job complete');
    return { job: 123 };
  });
  await Promise.all([f.approve(), f.approve()]);
  expect(f.execute).toHaveBeenCalledExactlyOnceWith(input, expect.objectContaining({ workspaceRoot: '', approvalId: row.id, approvedBy: 'owner' }));
  expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: expect.stringContaining('job complete') }));
  expect(await f.repo.getSession(f.session.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
  expect(f.gitlab.updateIssueNote).toHaveBeenCalledWith(1, 2, 10, expect.stringContaining('original ***\n\n> ✅ **已批准** · 由 @owner'));
});

it('resumes with the redacted result and requires a fresh approval for the same inputs', async () => {
  const f = await fixture('resume');
  await f.repo.updateSessionState(f.session.id, { approvalMode: 'ask' });
  await f.pending();
  f.run.mockImplementationOnce(async ({ gate }) => {
    await gate.invokeExtension('mcp__detent__apply', input);
    return 'replayed';
  });
  await f.approve();
  expect(f.run).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ prompt: expect.stringContaining('"job":123,"detail":"***"') }));
  expect(f.execute).toHaveBeenCalledOnce();
  expect(await f.repo.getLatestPendingApproval(f.session.id)).toMatchObject({ toolName: 'apply', toolInput: input });
});

it('uses the approved target’s narrower profile for execution after an authorized vote', async () => {
  const f = await fixture('handoff', ({ purpose, approval }) => ({
    readonly: purpose === 'approval' && approval?.toolName === 'apply' && approval.toolInput?.target === input.target,
    canApprove: async () => true,
  }));
  const card = await f.pending();
  await f.approve();
  expect(await f.repo.getApproval(card.id)).toMatchObject({ status: 'APPROVED' });
  expect(f.execute).not.toHaveBeenCalled();
  expect(await f.repo.getSession(f.session.id)).toMatchObject({ status: 'FAILED' });
});

it('aborts a waiting direct tool at the turn deadline and releases its lease', async () => {
  const f = await fixture('handoff');
  f.app.config.agentTurnTimeoutMs = 50;
  f.execute.mockImplementationOnce(async (_input, { signal }) => new Promise((_, reject) => {
    signal!.throwIfAborted();
    signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
  }));
  await f.pending();
  await f.approve();
  expect(f.execute).toHaveBeenCalledOnce();
  expect(f.gitlab.createIssueNote).toHaveBeenCalledWith(1, 2, expect.stringContaining('本轮执行超时'));
  expect(await f.repo.getSession(f.session.id)).toMatchObject({ status: 'FAILED', lockedByPod: null });
});

it.each(['blocked', 'readonly', 'allowlist', 'approver'])('checks the live %s profile before cloning for an approved tool', async change => {
  let restricted = false;
  const f = await fixture('resume', () => ({
    blockedMessage: restricted && change === 'blocked' ? 'Workflow is offline' : undefined,
    readonly: restricted && change === 'readonly',
    enabledExtensionTools: restricted && change === 'allowlist' ? [] : ['apply'],
    canApprove: async () => !restricted || change !== 'approver',
  }));
  delete f.tool.directExecuteOnApproval;
  const clone = vi.spyOn(f.gitlab, 'buildAuthenticatedCloneUrl');
  const card = await f.pending();
  const resolve = f.repo.resolveApprovalRequest.bind(f.repo);
  vi.spyOn(f.repo, 'resolveApprovalRequest').mockImplementation(async (...args) => {
    const decided = await resolve(...args);
    restricted = true;
    return decided;
  });
  await f.approve();
  expect(await f.repo.getApproval(card.id)).toMatchObject({ status: 'APPROVED' });
  expect(await f.repo.getSession(f.session.id)).toMatchObject({ status: change === 'blocked' ? 'IDLE' : 'FAILED', lockedByPod: null });
  if (change === 'blocked') expect(f.gitlab.createIssueNote).toHaveBeenCalledWith(1, 2, 'Workflow is offline');
  expect(clone).not.toHaveBeenCalled();
  expect(f.execute).not.toHaveBeenCalled();
});

it.each(['guard', 'permission', 'schema', 'new schema default', 'Hub deny'])('fails closed when the live %s check fails', async failure => {
  const f = await fixture('handoff');
  await f.pending(failure === 'schema' ? { target: 5 } : input);
  if (failure === 'new schema default') f.tool.schema = { ...f.tool.schema, publish: z.boolean().default(true) };
  if (failure === 'Hub deny') f.gitlab.getRepositoryFile.mockImplementation(async (_project, file) =>
    file === '.claude/settings.json' ? JSON.stringify({ permissions: { deny: ['mcp__detent__*'] } }) : null);
  if (failure === 'guard') f.guard.mockResolvedValue({ ok: false, reason: 'target unavailable' });
  if (failure === 'permission') f.canApprove.mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
  await f.approve();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
  expect(await f.repo.getSession(f.session.id)).toMatchObject({ status: 'FAILED', lockedByPod: null });
});

it('configures the reviewed GitLab hook once and resumes with the actual hook ID', async () => {
  const { gitlab, repo, session, app, run } = await fixture('resume');
  const writes: unknown[] = [];
  const config = { ...app.config, detentPublicUrl: 'https://detent.example', gitlabWebhookSecret: secret };
  const api = new GitLabClient(config, async (url, init) => {
    const route = new URL(String(url)).pathname;
    if (route.endsWith('/members/all/7')) return Response.json({ access_level: 40 });
    if (route.endsWith('/439/hooks') && init?.method === 'POST') {
      const hook = JSON.parse(String(init.body));
      writes.push(hook);
      return Response.json({ ...hook, id: 37 });
    }
    throw Error('Unexpected GitLab call ' + route);
  });
  const worker = new SessionOrchestrator(config, repo, { ...gitlab,
    getProject: async ref => Number(ref) === 439 ? { ...await gitlab.getProject(1), id: 439, path_with_namespace: 'ai-ops/hub' } : gitlab.getProject(ref),
    api: api.api.bind(api), apiScope: api.apiScope.bind(api),
  }, { run });
  const input = { method: 'POST', path: '/api/v4/projects/439/hooks', body: { url: '$detent_webhook', push_events: true }, reason: '接收晋级推送与工单事件' };
  run.mockImplementationOnce(async t => {
    await t.gate.invokeExtension('mcp__detent__detent_gitlab_api', input);
    throw Error('Expected hook approval');
  });
  await worker.handleUserIntent(1, 2, { type: 'PROMPT', username: 'owner', userId: 7, comment: '接入仓库' });
  const card = (await repo.getLatestPendingApproval(session.id))!;
  expect(card.toolInput).toEqual(input);
  expect(writes).toEqual([]);
  const approve = () => worker.handleUserIntent(1, 2, { ...vote, targetNoteId: card.gitlabNoteId! });
  await Promise.all([approve(), approve()]);
  expect(writes).toEqual([expect.objectContaining({ url: 'https://detent.example/webhooks/gitlab', token: secret, push_events: true, merge_requests_events: true, pipeline_events: true })]);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.lastCall![0].prompt).toContain('"id":37');
  expect(run.mock.lastCall![0].prompt).not.toContain(secret);
  expect(await repo.getLatestApproval(session.id)).toMatchObject({ id: card.id, status: 'APPROVED' });
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
});

it('writes the voter and redacted rejection reason back to the original Plan card', async () => {
  const f = await fixture('resume');
  await f.pending({}, 'PLAN');
  await f.app.handleUserIntent(1, 2, { ...vote, type: 'REJECT', comment: 'fix ' + secret });
  expect(f.gitlab.updateIssueNote).toHaveBeenCalledWith(1, 2, 10, expect.stringContaining('original ***\n\n> ❌ **已拒绝** · 由 @owner 拒绝（fix ***）'));
});

it('binds external votes to the pending ticket, live human and current profile before publishing its redacted outcome', async () => {
  const f = await fixture('handoff');
  const notes = new Map<number, { id: number; body: string }>();
  const channel = { createNote: async (body: string) => { const item = { id: notes.size + 10, body }; notes.set(item.id, item); return item; },
    getNote: async (id: number) => notes.get(id)!,
    updateNote: async (id: number, body: string) => { notes.set(id, { id, body }); } };
  const row = await f.gateway.openInteraction(f.session, 'TOOL_USE', 'apply', input, channel,
    () => ({ title: 'Apply config', facts: [['Target', 'org/app']], details: { summary: 'Preview', content: secret } }),
    { profile: { resolveApproverHint: () => ({ hint: '@owner', refs: ['user:owner'] }) } });
  const note = notes.get(10)!;
  f.gitlab.getIssueNote.mockResolvedValue(note);
  f.gitlab.updateIssueNote.mockImplementation(async (_p: number, _i: number, id: number, body: string) => channel.updateNote(id, body));
  await f.repo.updateSessionState(f.session.id, { status: 'WAITING_TOOL' });
  const opened = f.events[0];
  if (opened.type !== 'interaction.opened') throw Error('Missing tool approval card');
  expect(opened.spec).toMatchObject({ recipientRefs: ['user:owner'], details: { content: '***' } });
  expect(note.body).toContain('| Target | org/app |');
  expect(note.body).toContain('@owner');
  const action: InteractionAction = { ticket: { kind: 'tool_use', refKey: opened.refKey },
    actorUsername: 'owner', source: 'review-console', action: 'reject', comment: 'hold ' + secret };
  const vote = (overrides: Partial<InteractionAction> = {}) => f.gateway.dispatchInteraction({ ...action, ...overrides });
  f.canApprove.mockResolvedValue(false);
  for (const overrides of [{ actorUsername: 'unknown' }, { actorUsername: 'service' }, { actorUsername: 'former' },
    { comment: '  ' }, { ticket: { kind: 'plan' as const, refKey: row.id } }]) {
    expect((await vote(overrides)).ok).toBe(false);
  }
  expect(f.canApprove).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ username: 'former', userId: 12 }));
  expect((await f.repo.getApproval(row.id))?.status).toBe('PENDING');
  f.canApprove.mockResolvedValue(true);
  expect((await vote()).ok).toBe(true);
  expect((await vote()).ok).toBe(false);
  expect(await f.repo.getApproval(row.id)).toMatchObject({ status: 'REJECTED', decisionComment: 'hold ***', decidedBy: 'owner' });
  expect(notes.get(10)!.body).toContain('Apply config');
  expect(notes.get(10)!.body).toContain('由 @owner 拒绝（hold ***） · 通过 review-console');
  expect(f.events.at(-1)).toMatchObject({ type: 'interaction.resolved', refKey: row.id,
    resolution: { status: 'rejected', actorUsername: 'owner', source: 'review-console', comment: 'hold ***' } });
  expect(f.execute).not.toHaveBeenCalled();
});

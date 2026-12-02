import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { z } from 'zod';
import { InteractionGateway } from '../src/orchestrator/interaction-gateway.js';
import type { InteractionAction, InteractionEvent } from '../src/extensions.js';
import { defineExtensionTool, loadConfig, SessionOrchestrator, type DetentExtensionTool } from '../src/index.js';
import type { AgentRunner } from '../src/agent/runner.js';
import { bareProjects } from './bare-projects.js';
import { InMemoryDetentRepository } from './memory-repository.js';

const input = { target: 'org/app' };
const vote = { type: 'APPROVE', username: 'owner', userId: 7, targetNoteId: 10 } as const;
const secret = 'fixture-private-value';

async function fixture(mode: 'handoff' | 'resume') {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-direct-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const config = loadConfig({ DETENT_SECRET_API: secret, EPHEMERAL_ROOT: path.join(root, 'turns') });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 2, 'apply');
  const gitlab = { ...await bareProjects(root), getIssue: vi.fn(), hasApprovalPermission: vi.fn(async () => true),
    getIssueNote: vi.fn(async () => ({ id: 10, body: 'original ' + secret })), updateIssueNote: vi.fn(),
    syncIssueStatusLabel: vi.fn(), createIssueNote: vi.fn(async () => ({ id: 11 })) };
  const guard = vi.fn<NonNullable<DetentExtensionTool['guard']>>().mockResolvedValue({ ok: true });
  const execute = vi.fn<DetentExtensionTool['execute']>().mockResolvedValue({ job: 123, detail: secret });
  const tool = defineExtensionTool({ name: 'apply', description: '应用配置', schema: { target: z.string() },
    policy: 'always_approve', directExecuteOnApproval: mode, guard, execute });
  const canApprove = vi.fn(async () => true);
  const run = vi.fn<AgentRunner['run']>().mockResolvedValue('verified');
  const events: InteractionEvent[] = [];
  const members = [{ id: 7, username: 'owner' }, { id: 12, username: 'former' }, { id: 15, username: 'service', bot: true }];
  const gateway: InteractionGateway = new InteractionGateway(config, repo, { onEvent(event) { events.push(event); } }, {
    gitlab: { findHumanUser: async name => members.find(m => m.username === name), isBotUser: () => false },
    sessionVote: (s, intent, row) => app.voteOnApproval(s, intent, row), mrVote: async () => { throw Error('Unexpected MR vote'); },
  });
  const app = new SessionOrchestrator(config, repo, gitlab, { run }, {
    capabilities: [{ name: 'operations', enabled: true, tools: [tool] }],
    resolveTurnProfile: () => ({ enabledExtensionTools: ['apply'], canApprove }),
  }, undefined, gateway);
  async function pending(args: Record<string, unknown> = input, type: 'TOOL_USE' | 'PLAN' = 'TOOL_USE') {
    const plan = type === 'PLAN';
    const row = await repo.createApprovalRequest(session.id, type, plan ? 'Plan' : 'apply', args);
    await repo.updateApprovalNoteId(row.id, vote.targetNoteId);
    await repo.updateSessionState(session.id, { permissionMode: plan ? 'plan' : 'default', status: plan ? 'WAITING_PLAN' : 'WAITING_TOOL' });
    return row;
  }
  const approve = () => app.handleUserIntent(1, 2, vote);
  return { repo, session, gitlab, guard, execute, canApprove, run, app, pending, approve, events, gateway };
}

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

it.each(['guard', 'permission', 'schema'])('fails closed when the live %s check fails', async failure => {
  const f = await fixture('handoff');
  await f.pending(failure === 'schema' ? { target: 5 } : input);
  if (failure === 'guard') f.guard.mockResolvedValue({ ok: false, reason: 'target unavailable' });
  if (failure === 'permission') f.canApprove.mockResolvedValueOnce(true).mockResolvedValue(false);
  await f.approve();
  expect(f.execute).not.toHaveBeenCalled();
  expect(f.run).not.toHaveBeenCalled();
  expect(await f.repo.getSession(f.session.id)).toMatchObject({ status: 'FAILED', lockedByPod: null });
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

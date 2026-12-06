import { pipelineTarget } from './watch-fixture.js';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { loadConfig, SessionOrchestrator, type GitLabClient, type TurnProfile } from '../src/index.js';
import type { AgentRunner } from '../src/agent/runner.js';
import { transcriptPath } from '../src/agent/transcript-hydrator.js';
import { dispatchWebhook } from '../src/gitlab/webhook.js';
import { InMemoryDetentRepository } from './memory-repository.js';
import { bareProjects } from './bare-projects.js';

const tool = 'mcp__detent__detent_close_issue';
const input = { summary: '验收通过\r\n### 标题\r/reject' };

async function setup(profile: TurnProfile, projects: number[] = []) {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-close-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, 'review');
  await repo.updateSessionState(session.id, { approvalMode: 'turbo' });
  const gitlab = {
    ...await bareProjects(root), createIssueNote: vi.fn<GitLabClient['createIssueNote']>().mockResolvedValue({ id: 7 }),
    updateIssueNote: vi.fn(), syncIssueStatusLabel: vi.fn(), closeIssue: vi.fn(),
    getIssue: vi.fn(), hasApprovalPermission: vi.fn<GitLabClient['hasApprovalPermission']>().mockResolvedValue(true),
  };
  for (const id of projects) {
    const p = await gitlab.getProject(id);
    await repo.upsertWorktree({
      sessionId: session.id, targetProjectId: p.id, targetProjectPath: p.path_with_namespace,
      repoHttpUrl: p.http_url_to_repo, directoryName: 'project' + id, branchName: 'main', baseBranch: 'main',
      lastCommitSha: null, uncommittedDiff: null, status: 'ACTIVE',
    });
  }
  const run = vi.fn<AgentRunner['run']>();
  const config = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns'), GITLAB_BASE_URL: 'https://git.example' });
  const pod = new SessionOrchestrator(config, repo, gitlab, { run }, {
    resolveTurnProfile: () => ({ ...profile, enabledExtensionTools: ['detent_close_issue'] }),
  });
  const turn = (permissionMode: 'plan' | 'default') => permissionMode === 'plan'
    ? pod.resumeSession(session.id, 'review', { permissionMode })
    : pod.handleUserIntent(1, 42, { type: 'PROMPT', comment: 'review', userId: 4, username: 'dev' });
  const status = async () => (await repo.getSession(session.id))?.status;
  return { repo, session, gitlab, run, pod, turn, status };
}

it('keeps manual workflows open without advertising or registering the close tool', async () => {
  const { gitlab, run, turn, status } = await setup({ closePolicy: 'manual' });
  run.mockImplementation(async ({ gate, systemPrompt }) => {
    expect(gate.extensionTools.has(tool)).toBe(false);
    expect(systemPrompt).not.toContain('detent_close_issue');
    return 'reviewed';
  });
  await turn('default');
  expect(await status()).toBe('IDLE');
  expect(gitlab.closeIssue).not.toHaveBeenCalled();
});

it('checkpoints, archives work and publishes the final note before closing', async () => {
  const { repo, session, gitlab, run, turn, status } = await setup({ closePolicy: 'auto' }, [2, 3]);
  run.mockImplementation(async ({ gate, systemPrompt, sandbox, session }) => {
    expect(systemPrompt).toContain('detent_close_issue');
    expect(await gate.invokeExtension(tool, input)).toEqual({ scheduled: true, ...input });
    expect(gitlab.closeIssue).not.toHaveBeenCalled();
    const file = transcriptPath(sandbox.agentHome, sandbox.workspaceRoot, session.agentSessionId!);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"type":"assistant"}\n');
    return 'final report';
  });
  gitlab.closeIssue.mockImplementation(async () => {
    expect(await repo.getSessionMessages(session.id)).toHaveLength(1);
    expect(gitlab.updateIssueNote).toHaveBeenLastCalledWith(1, 42, 7, 'final report');
    for (const project of [2, 3])
      expect(await repo.findWorktree(session.id, project, 'main')).toMatchObject({
        status: 'ARCHIVED', lastCommitSha: expect.any(String),
      });
  });
  await turn('default');
  expect(await status()).toBe('DONE');
  expect(gitlab.closeIssue).toHaveBeenCalledExactlyOnceWith(1, 42);
  expect(gitlab.syncIssueStatusLabel).toHaveBeenLastCalledWith(1, 42, 'DONE');
});

it('requires an approved plan, resolved approvals and merged MRs before scheduling closure', async () => {
  const { repo, session, gitlab, run, pod, turn, status } = await setup({ closePolicy: 'auto' });
  run.mockImplementationOnce(async ({ gate }) => {
    await expect(gate.invokeExtension(tool, input)).rejects.toThrow('ExitPlanMode');
    await gate.canUseTool('ExitPlanMode', { plan: 'Finish and verify the work' });
    return 'plan';
  });
  await turn('plan');
  expect(await status()).toBe('WAITING_PLAN');
  expect(gitlab.closeIssue).not.toHaveBeenCalled();
  run.mockImplementationOnce(async ({ gate, session: current }) => {
    const pending = await repo.createApprovalRequest(session.id, 'TOOL_USE', 'detent_create_release', {});
    await expect(gate.invokeExtension(tool, input)).rejects.toThrow('尚有待审批项');
    await repo.resolveApprovalRequest(pending.id, 'REJECTED', 'dev', '', { sessionId: current.id, owner: current.lockedByPod });
    const mr = await repo.upsertMergeRequest({
      sessionId: session.id, targetProjectId: 2, targetProjectPath: 'org/app', mrIid: 3, mrTitle: 'change',
      mrWebUrl: 'https://git/org/app/-/merge_requests/3', sourceBranch: 'change', targetBranch: 'main',
      worktreeId: null, mrState: 'opened', latestPipelineId: null, latestPipelineStatus: null,
    });
    await expect(gate.invokeExtension(tool, input)).rejects.toThrow('尚有未合并的 MR');
    await repo.markMergeRequestMerged(mr.id, 'abc', 'dev');
    await repo.createSessionWatches([pipelineTarget(session.id, 2, 42, 'main')]);
    await expect(gate.invokeExtension(tool, input)).rejects.toThrow('未决的事件监听');
    await repo.cancelSessionWatches(session.id, { all: true });
    await gate.invokeExtension(tool, input);
    return 'verified';
  });
  const approve = () => pod.handleUserIntent(1, 42, { type: 'APPROVE', userId: 4, username: 'dev' });
  await approve();
  // The three failed closure guards require a fresh human vote even after the blockers clear.
  expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ toolName: 'detent_close_issue' });
  run.mockImplementationOnce(async ({ gate }) => { await gate.invokeExtension(tool, input); return 'verified'; });
  await approve();
  expect(await status()).toBe('DONE');
  expect(gitlab.closeIssue).toHaveBeenCalledExactlyOnceWith(1, 42);
});

it('shows active worktrees in the prompt and /status, and links pending pipelines by project', async () => {
  const { pod, repo, session, gitlab, run, turn } = await setup({ closePolicy: 'manual' }, [2]);
  run.mockResolvedValue('checked');
  await turn('default');
  expect(run.mock.calls[0][0].systemPrompt).toContain('org/project2 · main');
  expect(gitlab.updateIssueNote).toHaveBeenLastCalledWith(1, 42, 7, 'checked');
  await repo.createSessionWatches([pipelineTarget(session.id, 2, 103, 'main')]);
  await repo.createSessionWatches([pipelineTarget(session.id, 2, null, 'next/tag')]);
  await pod.handleUserIntent(1, 42, { userId: 4, username: 'owner', type: 'STATUS' });
  const body = gitlab.createIssueNote.mock.lastCall![2];
  expect(body).toContain('org/project2 · main @');
  expect(body).toContain('[org/project2 · #103 · main](<https://git.example/org/project2/-/pipelines/103>)');
  expect(body).toContain('[org/project2 · next/tag](<https://git.example/org/project2/-/pipelines?ref=next%2Ftag>)');
});

it('keeps the approved mode when a watch settles during the final note update', async () => {
  const { repo, session, gitlab, run, turn } = await setup({ closePolicy: 'manual' });
  const modes: string[] = [];
  run.mockImplementationOnce(async ({ session }) => {
    const [watch] = await repo.createSessionWatches([pipelineTarget(session.id, 2, 42, 'main')]);
    gitlab.updateIssueNote.mockImplementationOnce(async () => {
      await repo.resolveSessionWatches([{ watchId: watch.id, eventKey: 'terminal', resultSummary: 'success' }]);
    });
    return 'Waiting for CI';
  }).mockImplementationOnce(async ({ session }) => {
    modes.push(session.permissionMode);
    return 'Verified';
  });
  await turn('default');
  expect(modes).toEqual(['default']);
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', permissionMode: 'default' });
});

it('expires pending watches when the Issue is aborted, reset or closed', async () => {
  const { pod, repo, session, run, gitlab } = await setup({ closePolicy: 'manual' });
  gitlab.getIssue.mockResolvedValue({ state: 'closed' });
  run.mockResolvedValue('重新规划');
  const actor = { userId: 4, username: 'owner' };
  for (const action of ['ABORT', 'RESET', 'close'] as const) {
    await repo.createSessionWatches([pipelineTarget(session.id, 5, null, 'stable')]);
    if (action === 'close') await pod.handleIssueClosed(1, 42);
    else await pod.handleUserIntent(1, 42, { ...actor, type: action });
    expect((await repo.listSessionWatches(session.id)).every(w => w.status === 'EXPIRED')).toBe(true);
    expect(await repo.listSessionWatches(session.id, true)).toEqual([]);
  }
});

it.each(['error', 'abort during flush', 'cold hold', 'new blocker'])('discards a scheduled close on %s', async failure => {
  const { gitlab, run, turn, status, repo, session } = await setup({ closePolicy: 'auto' });
  const scheduled = vi.fn();
  run.mockImplementation(async ({ gate, controller }) => {
    scheduled(await gate.invokeExtension(tool, input));
    if (failure === 'error') throw Error('run failed');
    if (failure === 'abort during flush') gitlab.updateIssueNote.mockImplementationOnce(() => controller.abort());
    if (failure === 'cold hold') await gate.canUseTool('AskUserQuestion', { questions: [{ question: '确认？' }] });
    if (failure === 'new blocker') await repo.createApprovalRequest(session.id, 'TOOL_USE', 'detent_create_release', {});
    return 'reviewed';
  });
  await turn('default');
  expect(scheduled).toHaveBeenCalledExactlyOnceWith({ scheduled: true, ...input });
  expect(await status()).toBe(failure === 'cold hold' ? 'WAITING_TOOL' : 'FAILED');
  if (failure === 'error' || failure === 'cold hold') {
    const hint = failure === 'error' ? '可直接补充说明重试，或发送 `/reset` 重置会话。' : '💬 需要你的确认，请查看下方问题并直接回复。';
    expect(gitlab.updateIssueNote).toHaveBeenLastCalledWith(expect.any(Number), expect.any(Number), expect.any(Number), expect.stringContaining(hint));
  }
  expect(gitlab.closeIssue).not.toHaveBeenCalled();
});

it.each(['thumbsup', 'thumbsdown'])('honors %s on a close approval after cold hold', async reaction => {
  const { gitlab, repo, session, run, pod, turn, status } = await setup({ closePolicy: 'approve' });
  run.mockImplementation(async ({ gate }) => {
    await gate.invokeExtension(tool, input);
    return 'reviewed';
  });
  await turn('default');
  expect(await status()).toBe('WAITING_TOOL');
  expect(gitlab.closeIssue).not.toHaveBeenCalled();
  const card = (await repo.getLatestPendingApproval(session.id))!;
  const body = gitlab.createIssueNote.mock.lastCall![2];
  expect(body).toContain('验收通过\n### 标题\n\\/reject');
  expect(body).toContain('请项目成员');
  if (reaction === 'thumbsdown') run.mockImplementationOnce(async ({ prompt }) => {
    expect(prompt).toContain('审批人拒绝');
    return 'kept open';
  });
  await dispatchWebhook(pod, {
    object_kind: 'emoji', project_id: 1, issue: { iid: 42 }, user: { id: 4, username: 'dev' },
    object_attributes: { awardable_type: 'Note', awardable_id: card.gitlabNoteId!, name: reaction },
  });
  expect(run).toHaveBeenCalledTimes(reaction === 'thumbsup' ? 1 : 2);
  expect(await status()).toBe(reaction === 'thumbsup' ? 'DONE' : 'IDLE');
  expect(gitlab.closeIssue).toHaveBeenCalledTimes(reaction === 'thumbsup' ? 1 : 0);
});

it('requests a single human close approval in plan mode for an assigned unified Issue', async () => {
  const { gitlab, repo, session, run, pod, turn, status } = await setup({
    closePolicy: 'auto', assignedToBot: true, allowPlanCloseApproval: true,
  });
  run.mockImplementation(async ({ gate, systemPrompt }) => {
    expect(systemPrompt).toContain('你负责推进本工单');
    await gate.invokeExtension(tool, input);
    return '验收通过';
  });
  await turn('plan');
  expect(await status()).toBe('WAITING_TOOL');
  expect(gitlab.closeIssue).not.toHaveBeenCalled();
  const card = (await repo.getLatestPendingApproval(session.id))!;
  expect(card.toolName).toBe('detent_close_issue');
  await pod.handleUserIntent(1, 42, { type: 'APPROVE', targetNoteId: card.gitlabNoteId!, userId: 7, username: 'owner' });
  expect(await status()).toBe('DONE');
  expect(gitlab.closeIssue).toHaveBeenCalledExactlyOnceWith(1, 42);
  expect(gitlab.createIssueNote.mock.calls.filter(([, , body]) => body.includes('工单闭环关闭审批'))).toHaveLength(1);
});

it.each(['watch', 'mr'] as const)('retains default mode across an idle %s wait and a new human request', async kind => {
  const { repo, session, run, pod, turn } = await setup({ closePolicy: 'manual' });
  run.mockImplementationOnce(async () => {
    if (kind === 'watch') await repo.createSessionWatches([pipelineTarget(session.id, 2, 42, 'main')]);
    else await repo.upsertMergeRequest({ sessionId: session.id, targetProjectId: 2, targetProjectPath: 'org/app', mrIid: 3,
      mrState: 'opened', mrWebUrl: '', mrTitle: 'review', sourceBranch: 'feature', targetBranch: 'main', worktreeId: null,
      latestPipelineId: null, latestPipelineStatus: null });
    return 'waiting';
  });
  await turn('default');
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', permissionMode: 'default' });
  run.mockImplementationOnce(async ({ session, systemPrompt }) => {
    expect(session.permissionMode).toBe('default');
    if (kind === 'watch') expect(systemPrompt).toContain('Verify the pipeline result');
    return 'progress';
  });
  await pod.deliverSystemEvent(session.id, 'progress', 'Check the dependency');
  run.mockResolvedValueOnce('new request');
  await pod.handleUserIntent(1, 42, { type: 'PROMPT', userId: 7, username: 'owner', comment: 'New work' });
  expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', permissionMode: 'default' });
});

it('preserves DONE when GitLab accepts the close but label synchronization fails', async () => {
  const { run, turn, gitlab, status } = await setup({ closePolicy: 'auto' });
  run.mockImplementation(async ({ gate }) => {
    await gate.invokeExtension(tool, input);
    return 'reviewed';
  });
  gitlab.syncIssueStatusLabel.mockImplementation(async (_project, _iid, status) => {
    if (status === 'DONE') throw Error('label sync failed');
  });
  await expect(turn('default')).rejects.toThrow('label sync failed');
  expect(await status()).toBe('DONE');
  expect(gitlab.closeIssue).toHaveBeenCalledExactlyOnceWith(1, 42);
});

it.each([true, false])('rechecks the human principal on an assigned audit callback (authorized=%s)', async authorized => {
  const { repo, pod, gitlab, run, session, turn, status } = await setup({
    name: 'audit', readonly: true, allowReadonlyClose: true, assignedToBot: true, closePolicy: 'auto',
  });
  run.mockResolvedValueOnce('Inspection in progress');
  await turn('default');
  gitlab.hasApprovalPermission.mockImplementation(async (_project, user) => user === 4 && authorized);
  run.mockImplementationOnce(async ({ gate }) => {
    expect(gate.extensionTools.has(tool)).toBe(true);
    expect(await gate.preflight('Bash', { command: 'pwd' })).toMatchObject({ behavior: 'deny' });
    await gate.invokeExtension(tool, input);
    return 'Inspection complete';
  });
  await repo.enqueueSessionInbox({ sessionId: session.id, eventId: 'callback', sourceKind: 'system', continuesTurn: true, content: 'Inspection completed' });
  await pod.wakeSession(session, 'inbox');
  expect(await status()).toBe(authorized ? 'DONE' : 'WAITING_TOOL');
  expect(gitlab.closeIssue).toHaveBeenCalledTimes(authorized ? 1 : 0);
});

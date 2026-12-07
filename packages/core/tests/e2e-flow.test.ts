import { WatchEngine } from '../src/orchestrator/watch-engine.js';
import { TriageDispatcher } from '../src/router/triage-dispatcher.js';
import { GitLabClient } from '../src/gitlab/client.js';
import { it, expect, vi } from 'vitest';
import { z } from 'zod';
import { mkdtemp, mkdir, readdir, readFile, appendFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../src/config.js';
import { InMemoryDetentRepository } from './memory-repository.js';
import { createWebhookApp, dispatchWebhook } from '../src/gitlab/webhook.js';
import { SessionBusy, SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { WebhookJournal } from '../src/gitlab/webhook-journal.js';
import { webhookPayload } from '../src/gitlab/webhook.js';
import { transcriptPath } from '../src/agent/transcript-hydrator.js';
import type { TurnInput } from '../src/agent/runner.js';
import { bareProjects } from './bare-projects.js';
import type { GitLabWebhookPayload } from '../src/types.js';
import type { DetentExtensions } from '../src/extensions.js';

const actor = { id: 7, username: 'dev', name: 'dev' };
const project = { id: 1, path_with_namespace: 'org/hub', http_url_to_repo: 'https://git/hub' };
const issue = {
  id: 123,
  iid: 42,
  title: 'two services',
  description: 'implement',
  state: 'opened' as const,
  action: 'open' as const,
  url: '',
};
const opened = { object_kind: 'issue' as const, project, user: actor, object_attributes: issue };
const reopened = { ...opened, object_attributes: { ...issue, action: 'reopen' as const } };
const reopenNote = '> 🔄 工单已重新打开，保留此前上下文。请直接回复需要补充或调整的内容。';
let nextNoteId = 100;
const note = (body: string, user = actor) => ({
  object_kind: 'note' as const,
  project,
  user,
  issue,
  object_attributes: { id: nextNoteId++, note: body, noteable_id: 123, noteable_type: 'Issue' as const, url: '' },
});
const emoji = (id: number) => ({
  object_kind: 'emoji' as const,
  project,
  project_id: 1,
  user: actor,
  issue,
  object_attributes: {
    id: 1,
    awardable_type: 'Note' as const,
    awardable_id: id,
    name: 'thumbsup',
    action: 'award' as const,
  },
});
async function mockGitLab(root: string) {
  const notes: string[] = [];
  const projects = await bareProjects(root);
  return {
    ...projects,
    getProject: async (id: string | number) => ({ ...await projects.getProject(id), web_url: 'https://git/org/project' + id }),
    notes,
    isBotUser: (id?: number) => id === 99,
    getBotIdentity: () => ({ id: 99, username: 'bot', name: 'Bot' }),
    getIssue: vi.fn<GitLabClient['getIssue']>(async () => ({ ...issue, author: { id: 17, username: 'requester', name: 'Requester' }, labels: ['review'] })),
    hasApprovalPermission: async (_: number, user: number) => user === actor.id,
    createIssueNote: async (_: number, __: number, body: string) => ({ id: notes.push(body) }),
    getIssueNote: async (_: number, __: number, id: number) => ({ id, body: notes[id - 1] }),
    updateIssueNote: async (_: number, __: number, id: number, body: string) => { notes[id - 1] = body; },
    syncIssueStatusLabel: vi.fn(),
  };
}

it('auto-allows local development, resumes an extension approval and a user question and reports two MRs and a pipeline', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-flow-'));
  try {
    const gitlab = await mockGitLab(root);
    gitlab.createMergeRequest.mockImplementation(async (p, i) => ({
      iid: 1,
      title: i.title,
      web_url: 'https://git/' + p + '/mr/1',
      state: 'opened',
      source_branch: i.source_branch,
      target_branch: i.target_branch,
    }));
    const repo = new InMemoryDetentRepository();
    const config = loadConfig({
      EPHEMERAL_ROOT: path.join(root, 'turns'),
      GITLAB_WEBHOOK_SECRET: 'test',
    });
    const dirs: string[] = [];
    const ids = new Set<string>();
    const runner = {
      run: vi.fn(async (t: TurnInput) => {
        dirs.push(t.sandbox.rootDir);
        const id = t.session.agentSessionId!;
        ids.add(id);
        const file = transcriptPath(t.sandbox.agentHome, t.sandbox.workspaceRoot, id);
        await mkdir(path.dirname(file), { recursive: true });
        const log = async (type: string) =>
          appendFile(file, JSON.stringify({ uuid: randomUUID(), type }) + '\n');
        if (t.session.permissionMode === 'plan') {
          expect(t.resume).toBe(false);
          await log('plan');
          await t.gate.canUseTool('ExitPlanMode', { plan: '方案：修改两个服务。' });
          return '方案：修改两个服务。';
        }
        expect(t.resume).toBe(true);
        expect(await readFile(file, 'utf8')).toContain('"type":"plan"');
        const paths: string[] = [];
        for (const project of [2, 3])
          paths.push(
            String(await t.gate.invokeExtension('mcp__detent__detent_checkout_worktree', { project, branch_name: 'issue/42' })),
          );
        const edited = path.join(t.sandbox.workspaceRoot, 'projects', paths[0], 'work');
        if (dirs.length === 2) {
          await writeFile(edited, 'in progress');
          await log('coding');
        } else expect(await readFile(edited, 'utf8')).toBe('in progress');
        if (dirs.length < 4) {
          t.appendText?.('已核对两个仓库。');
          t.appendText?.('保留本轮依据。');
          t.progress({ id: 'check', name: 'Read', input: 'README.md', result: 'ok' });
          const permission = await t.gate.canUseTool('Bash', { command: 'npm run build' });
          expect(permission.behavior).toBe('allow');
          if (dirs.length === 2) await t.gate.invokeExtension('mcp__detent__release', {});
          await log('question');
        }
        if (dirs.length === 3) await t.gate.canUseTool('AskUserQuestion', { questions: [{ question: '目标分支？' }] });
        expect(t.prompt).toContain('审批说明：main');
        for (const [i, dir] of paths.entries()) {
          await writeFile(path.join(t.sandbox.workspaceRoot, 'projects', dir, 'done'), 'yes');
          await t.gate.invokeExtension('mcp__detent__detent_commit_and_push', {
            directory_name: dir,
            commit_message: 'implement',
          });
          const mrInput = {
            project: i + 2,
            source_branch: 'issue/42',
            target_branch: 'main',
            title: 'feature',
            description: i === 0 ? 'See org/project1#420\n\n来源工单：#42' : 'See org/project1#42',
          };
          const mr = await t.gate.invokeExtension('mcp__detent__detent_create_mr', mrInput);
          expect(mr).toMatchObject({ linkedHubIssue: 'https://git/org/project1/-/issues/42' });
          t.progress({ id: String(i), name: 'detent_create_mr', input: JSON.stringify(mrInput), result: JSON.stringify(mr) });
        }
        await log('done');
        return '完成';
      }),
    };
    const errors: unknown[] = [];
    function pod(podId: string) {
      const orch = new SessionOrchestrator({ ...config, podId }, repo, gitlab, runner, {
        tools: [{ name: 'release', description: 'Release', schema: {}, policy: 'write', guard: async () => ({ ok: true, policy: 'manual' }), execute: vi.fn() }],
      });
      const client = Object.assign(new GitLabClient(config, async () => { throw Error('Unexpected GitLab API call'); }), gitlab, {
        listOpenMergeRequestsByBranch: vi.fn().mockResolvedValue([{ iid: 1 }]),
        getMergeRequest: vi.fn().mockResolvedValue({ iid: 1, state: 'opened', assignees: [] }),
        getRepositoryFile: vi.fn().mockResolvedValue(null),
      });
      const engine = new WatchEngine({ config, repo, gitlab: client, wakeQueuedIssue: session => orch.wakeQueuedIssue(session) });
      const dispatcher = new TriageDispatcher(orch, client, runner, engine);
      return new WebhookJournal(repo, config.gitlabHubProjectId, (batch, signal) => dispatcher.dispatch(batch, signal), error => errors.push(error));
    }
    let route = pod('A');
    const app = createWebhookApp(config, gitlab, event => route.receive(event));
    const send = async (e: GitLabWebhookPayload) =>
      app.inject({
        url: '/webhooks/gitlab',
        method: 'POST',
        headers: { 'x-gitlab-token': 'test', 'idempotency-key': randomUUID() },
        payload: e,
      });
    expect((await app.inject({ url: '/healthz' })).json()).toMatchObject({ ok: true });
    expect(
      (await app.inject({ url: '/webhooks/gitlab', method: 'POST', payload: opened })).statusCode,
    ).toBe(401);
    expect((await send({ ...opened, user: { ...actor, id: 99 } })).statusCode).toBe(200);
    expect(await repo.getSessionByIssue(1, 42)).toBeNull();
    const planned = await repo.getOrCreateSession(1, 42, issue.title);
    await repo.updateSessionState(planned.id, { permissionMode: 'plan' });
    expect((await send(opened)).statusCode).toBe(202);
    await route.drain();
    const s = (await repo.getSessionByIssue(1, 42))!;
    expect(s.status).toBe('WAITING_PLAN');
    expect(await readdir(config.ephemeralRoot)).toEqual(['.repo-cache']);
    const plan = (await repo.getLatestPendingApproval(s.id))!;
    expect(plan.toolInput).toEqual({});
    expect(gitlab.notes[plan.gitlabNoteId! - 1]).toContain('方案：修改两个服务。');
    await send(note('/approve', { ...actor, id: 9 }));
    await route.drain();
    expect((await repo.getApproval(plan.id))?.status).toBe('PENDING');
    await send(emoji(plan.gitlabNoteId! + 10));
    await route.drain();
    expect(runner.run).toHaveBeenCalledTimes(1);
    // Approval can arrive while the planning worker is still releasing its lease.
    await repo.acquireSessionLease(s.id, 'planning-worker', 10);
    const waiting = vi.spyOn(repo, 'acquireSessionLease');
    await send(emoji(plan.gitlabNoteId!));
    await vi.waitFor(() => expect(waiting).toHaveBeenCalled());
    expect((await repo.getApproval(plan.id))?.status).toBe('PENDING');
    await repo.releaseSessionLease(s.id, 'planning-worker');
    await route.drain();
    expect(await repo.getLatestPendingApproval(s.id)).toMatchObject({ approvalType: 'TOOL_USE' });
    expect(gitlab.notes.some(body => body.startsWith('📋 已提交操作审批，请在下方的审批卡中点 👍 放行或 👎 拒绝。\n\n已核对两个仓库。保留本轮依据。\n\n<details><summary>🔍'))).toBe(true);
    expect(runner.run.mock.calls[1][0].prompt).toBe('实施方案已获批准，请按方案开始实施。');
    expect(await readdir(config.ephemeralRoot)).toEqual(['.repo-cache']);
    await send(note('请调整命令'));
    await route.drain();
    expect(gitlab.notes.at(-1)).toContain('当前正在等待上方审批卡确认');
    expect(await repo.getLatestPendingApproval(s.id)).toMatchObject({ approvalType: 'TOOL_USE', status: 'PENDING' });
    route = pod('B');
    await send(note('/approve'));
    await route.drain();
    expect(await repo.getLatestPendingApproval(s.id)).toMatchObject({ approvalType: 'ASK_USER' });
    expect(gitlab.notes.some(body => body.startsWith('💬 需要你的确认，请查看下方问题并直接回复。\n\n已核对两个仓库。保留本轮依据。\n\n<details><summary>🔍'))).toBe(true);
    expect(await readdir(config.ephemeralRoot)).toEqual(['.repo-cache']);
    route = pod('C');
    await send(note('main'));
    await route.drain();
    expect(await repo.getSession(s.id)).toMatchObject({
      status: 'IDLE',
      lockedByPod: null,
      lastMessageSeq: 4,
    });
    expect(gitlab.notes.some(body => body.includes('🔍 工具调用轨迹（2 步）') && body.includes('2. **`detent_create_mr`**'))).toBe(true);
    expect(ids.size).toBe(1);
    expect(runner.run.mock.calls[2][0].prompt).toContain('工具 release 已由');
    expect(runner.run.mock.calls[3][0].prompt).toContain('AskUserQuestion');
    expect(new Set(dirs).size).toBe(4);
    expect(await repo.listSessionMergeRequests(s.id)).toHaveLength(2);
    expect(gitlab.createMergeRequest.mock.calls.map(([, input]) => input.description)).toEqual([
      'See org/project1#420\n\n来源工单：https://git/org/project1/-/issues/42\n\n<!-- detent-issue:org/project1#42 -->',
      'See org/project1#42\n\n来源工单：https://git/org/project1/-/issues/42\n\n<!-- detent-issue:org/project1#42 -->',
    ]);
    for (const [, input] of gitlab.createMergeRequest.mock.calls) expect(input.assignee_ids).toEqual([99]);
    runner.run.mockResolvedValueOnce('完成');
    await send({
      object_kind: 'pipeline',
      project: { ...project, id: 3, web_url: '' },
      object_attributes: { id: 77, ref: 'issue/42', sha: 'abc', status: 'failed' },
    });
    await route.drain();
    expect((await repo.findMergeRequestByBranch(3, 'issue/42'))[0].latestPipelineStatus).toBe('failed');
    expect(runner.run.mock.lastCall?.[0].prompt).toContain('failed');
    expect((await repo.getSession(s.id))?.continuationSpeakerId).toBe(actor.id);
    expect(await readdir(config.ephemeralRoot)).toEqual(['.repo-cache']);
    expect(errors).toEqual([]);
    await app.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30000);

it.each([
  ['  /plan\n设计新接口  ', 7, 'plan', '设计新接口'],
  ['/plan 修复接口', 7, 'plan', '修复接口'],
  ['/plan', 7, 'plan', ''],
  ['/planner', 7, 'default', '/planner'],
  ['/plan 私有需求', 8, 'default', '/plan 私有需求'],
] as const)('routes an opening description %j from user %i', async (description, id, mode, task) => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-open-plan-'));
  try {
    const repo = new InMemoryDetentRepository();
    const run = vi.fn(async (turn: TurnInput) => {
      expect(turn.session).toMatchObject({ permissionMode: mode, status: mode === 'plan' ? 'PLANNING' : 'CODING' });
      expect(turn.prompt.trimEnd()).toBe([issue.title, task].filter(Boolean).join('\n'));
      if (mode === 'plan') await turn.gate.canUseTool('ExitPlanMode', { plan: '实施方案正文' });
      return '实施方案正文';
    });
    const pod = new SessionOrchestrator(loadConfig({ EPHEMERAL_ROOT: root }), repo, await mockGitLab(root), { run });
    await pod.handleIssueOpened({ ...opened, user: { ...actor, id }, object_attributes: { ...issue, description } });
    expect(run).toHaveBeenCalledOnce();
    expect((await repo.getSessionByIssue(1, issue.iid))?.status).toBe(mode === 'plan' ? 'WAITING_PLAN' : 'IDLE');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each([['/plan', true], ['/plan', false], ['/abort', true]] as const)(
  'closes the interrupted progress note for %s (same pod %s)', async (command, local) => {
    const root = await mkdtemp(path.join(tmpdir(), 'detent-stop-note-'));
    try {
      const repo = new InMemoryDetentRepository();
      const gitlab = await mockGitLab(root);
      const config = { ...loadConfig({ EPHEMERAL_ROOT: root }), leaseTtlSeconds: 2 };
      let wrotePartial!: () => void;
      const partialReady = new Promise<void>(resolve => { wrotePartial = resolve; });
      const run = vi.fn(async ({ controller, session, resume, sandbox, gate }: TurnInput) => {
        if (session.permissionMode === 'plan') {
          expect(resume).toBe(false);
          expect(await repo.getSessionMessages(session.id)).toEqual([]);
          await gate.canUseTool('ExitPlanMode', { plan: '拟定的实施方案' });
          return '';
        }
        const file = transcriptPath(sandbox.agentHome, sandbox.workspaceRoot, session.agentSessionId!);
        await mkdir(path.dirname(file), { recursive: true });
        await appendFile(file, JSON.stringify({ type: 'assistant', text: 'partial' }) + '\n');
        controller.signal.throwIfAborted();
        const stopped = new Promise<void>(resolve => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
        wrotePartial();
        await stopped;
        controller.signal.throwIfAborted();
        return '';
      });
      const pod = new SessionOrchestrator(config, repo, gitlab, { run });
      const running = pod.handleIssueOpened(opened);
      await partialReady;
      const other = local ? pod : new SessionOrchestrator({ ...config, podId: 'other' }, repo, gitlab, { run });
      await Promise.all([dispatchWebhook(other, note(command)), running]);
      expect(gitlab.notes[0]).toBe(command === '/plan' ? '> 📋 已切换至方案阶段，正在下方拟定实施方案。' : '本轮已中止。');
    } finally { await rm(root, { recursive: true, force: true }); }
  });

it('revises plans, ignores superseded cards, resets transcript context and reports status', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-revision-'));
  try {
    const gitlab = await mockGitLab(root);
    const config = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') });
    const repo = new InMemoryDetentRepository();
    const modes: string[] = [];
    const runner = {
      run: vi.fn(async (t: TurnInput) => {
        const transcript = transcriptPath(
          t.sandbox.agentHome,
          t.sandbox.workspaceRoot,
          t.session.agentSessionId!,
        );
        modes.push(t.session.permissionMode);
        await mkdir(path.dirname(transcript), { recursive: true });
        if (t.resume) expect((await readFile(transcript, 'utf8')).length).toBeGreaterThan(0);
        else await expect(readFile(transcript)).rejects.toMatchObject({ code: 'ENOENT' });
        await appendFile(transcript, JSON.stringify({ type: 'assistant', uuid: randomUUID() }) + '\n');
        if (t.session.permissionMode === 'plan') await t.gate.canUseTool('ExitPlanMode', { plan: t.prompt });
        return t.prompt;
      }),
    };
    const pod = new SessionOrchestrator(config, repo, gitlab, runner);
    await repo.getOrCreateSession(1, 42, issue.title);
    const startPlan = note('/plan');
    await dispatchWebhook(pod, startPlan);
    const first = (await repo.getSessionByIssue(1, 42))!;
    const original = (await repo.getLatestPendingApproval(first.id))!;
    const send = (e: GitLabWebhookPayload) => dispatchWebhook(pod, e);
    await send(startPlan);
    expect((await repo.getLatestPendingApproval(first.id))?.id).toBe(original.id);
    expect(modes).toEqual(['plan']);
    await send(note('换一个方案'));
    expect((await repo.getApproval(original.id))?.status).toBe('EXPIRED');
    expect(gitlab.notes[original.gitlabNoteId! - 1]).toContain('⏹️ **已失效**');
    await send(emoji(original.gitlabNoteId!));
    await send(note('/reject 增加测试步骤'));
    expect(modes).toEqual(['plan', 'plan', 'plan']);
    expect(runner.run.mock.calls[2][0].prompt).toBe('实施方案未获批准，请重新调整方案。\n修改意见：增加测试步骤');
    await send(note('/approve 先修改网关'));
    expect(runner.run.mock.calls[3][0].prompt).toBe('实施方案已获批准，请按方案开始实施。\n附加说明：先修改网关');
    await send(note('/plan 评估下一步'));
    await send(note('/abort'));
    await send(note('/status'));
    expect(gitlab.notes.at(-1)).toContain('💤 **待命**');
    expect(await repo.getLatestPendingApproval(first.id)).toBeNull();
    await send(note('/reset Fresh start'));
    const fresh = runner.run.mock.calls.at(-1)![0];
    expect(fresh.prompt).toBe('Fresh start');
    expect(fresh.systemPrompt).toContain('仅按重置后的新指令执行');
    expect(fresh.systemPrompt).not.toContain(issue.title);
    expect(modes).toEqual(['plan', 'plan', 'plan', 'default', 'plan', 'default']);
    const reset = (await repo.getSessionByIssue(1, 42))!;
    expect(reset.id).toBe(first.id);
    expect(reset.agentSessionId).not.toBe(first.agentSessionId);
    expect(reset.lastMessageSeq).toBe(1);
    expect(await repo.getSessionMessages(first.id)).toHaveLength(1);
    gitlab.getIssue.mockResolvedValueOnce({ ...issue, state: 'closed', labels: [] }).mockResolvedValueOnce({ ...issue, state: 'closed', labels: [] });
    await pod.handleIssueClosed(1, 42);
    await repo.updateSessionState(reset.id, { permissionMode: 'plan', recoveryAttempts: 2 });
    const beforeReopen = runner.run.mock.calls.length;
    await send(reopened);
    await send(reopened);
    expect(await repo.getSessionByIssue(1, 42)).toMatchObject({
      id: reset.id, status: 'IDLE', permissionMode: 'default', agentSessionId: reset.agentSessionId,
      lastMessageSeq: 1, recoveryAttempts: 0,
    });
    expect(runner.run).toHaveBeenCalledTimes(beforeReopen);
    expect(gitlab.notes.filter(body => body === reopenNote)).toHaveLength(1);
    expect(gitlab.syncIssueStatusLabel).toHaveBeenLastCalledWith(1, 42, 'IDLE');
    await send(note('/plan'));
    const oldPlan = (await repo.getLatestPendingApproval(reset.id))!;
    const count = modes.length;
    await repo.enqueueSessionInbox({ sessionId: reset.id, eventId: 'old-note', sourceKind: 'note', content: 'obsolete' });
    await send(note('/reset'));
    expect(modes).toHaveLength(count);
    expect(await repo.drainSessionInbox(reset.id)).toEqual([]);
    expect(await repo.getSession(reset.id)).toMatchObject({ status: 'IDLE', agentSessionId: null });
    expect(gitlab.notes[oldPlan.gitlabNoteId! - 1]).toContain('已失效** · 工单已重置');
    gitlab.getIssue.mockResolvedValueOnce({ ...issue, state: 'closed', labels: [] }).mockResolvedValueOnce({ ...issue, state: 'closed', labels: [] });
    await pod.handleIssueClosed(1, 42);
    await send(reopened);
    expect(gitlab.notes.at(-1)).toBe(reopenNote);
    expect(await repo.getSession(reset.id)).toMatchObject({ status: 'IDLE', agentSessionId: null, lastMessageSeq: 0 });
    expect(runner.run).toHaveBeenCalledTimes(count);
    expect(await readdir(config.ephemeralRoot)).toEqual(['.repo-cache']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each(['reopen first', 'comment first', 'comment during acknowledgement'] as const)(
  'runs only the new comment when GitLab delivers %s', async order => {
    const root = await mkdtemp(path.join(tmpdir(), 'detent-reopen-'));
    const config = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns'), GITLAB_WEBHOOK_SECRET: 'test' });
    const repo = new InMemoryDetentRepository();
    const gitlab = await mockGitLab(root);
    const run = vi.fn(async (turn: TurnInput) => 'Processed ' + turn.prompt);
    const pod = new SessionOrchestrator(config, repo, gitlab, { run });
    const app = createWebhookApp(config, gitlab, event => dispatchWebhook(pod, webhookPayload.parse(event.raw), event.eventId));
    const send = async (payload: object) => {
      const response = await app.inject({ url: '/webhooks/gitlab', method: 'POST', headers: { 'x-gitlab-token': 'test' }, payload });
      expect(response.statusCode).toBe(202);
    };
    try {
      const s = await repo.getOrCreateSession(1, 42, issue.title);
      await repo.updateSessionState(s.id, { status: 'DONE', permissionMode: 'plan', recoveryAttempts: 2, agentSessionId: 'prior' });
      await repo.acquireSessionLease(s.id, 'fixture', 60);
      await repo.appendIncrementalMessages(s.id, [{ seq: 1, messageUuid: null, messageType: 'user', rawJsonLine: '{"type":"user"}' }], 'fixture');
      await repo.releaseSessionLease(s.id, 'fixture');
      const comment = { ...note('change the target branch'), issue: { ...issue, state: 'closed' } };
      if (order === 'comment during acknowledgement') {
        const create = gitlab.createIssueNote;
        vi.spyOn(gitlab, 'createIssueNote').mockImplementationOnce(async (project, iid, body) => {
          await send(comment);
          return create(project, iid, body);
        });
        await send(reopened);
      } else {
        const events = order === 'comment first' ? [comment, reopened] : [reopened, comment];
        for (const event of events) await send(event);
      }
      await send(comment);
      await send(reopened);
      expect(run.mock.calls.map(([turn]) => [turn.resume, turn.prompt])).toEqual([[true, '@dev: change the target branch']]);
      expect(gitlab.notes.filter(body => body === reopenNote)).toHaveLength(order === 'comment first' ? 0 : 1);
      expect(gitlab.notes.at(-1)).toContain('Processed @dev: change the target branch');
      expect(await repo.getSession(s.id)).toMatchObject({ status: 'IDLE', permissionMode: 'default',
        agentSessionId: 'prior', recoveryAttempts: 0, lockedByPod: null });
      expect(await repo.drainSessionInbox(s.id)).toEqual([]);
      // A retried comment from a previous opening cannot resurrect the now-completed session.
      gitlab.getIssue.mockResolvedValueOnce({ ...issue, state: 'closed', labels: [] }).mockResolvedValueOnce({ ...issue, state: 'closed', labels: [] });
      await pod.handleIssueClosed(1, 42);
      await send(comment);
      expect((await repo.getSession(s.id))?.status).toBe('DONE');
      expect(run).toHaveBeenCalledOnce();
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('requires a member and a live open Issue before starting a never-run closed session', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-first-reopen-'));
  try {
    const repo = new InMemoryDetentRepository();
    const gitlab = await mockGitLab(root);
    const s = await repo.getOrCreateSession(1, 42, issue.title);
    await repo.updateSessionState(s.id, { status: 'DONE' });
    const run = vi.fn(async (turn: TurnInput) => turn.prompt);
    const pod = new SessionOrchestrator(loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') }), repo, gitlab, { run });
    const outsider = { ...actor, id: 8 };
    await dispatchWebhook(pod, { ...reopened, user: outsider });
    await dispatchWebhook(pod, note('unauthorized request', outsider));
    const live = await gitlab.getIssue(1, 42);
    gitlab.getIssue.mockResolvedValueOnce({ ...live, state: 'closed' }).mockResolvedValueOnce({ ...live, state: 'closed' });
    await dispatchWebhook(pod, reopened);
    await dispatchWebhook(pod, note('still closed'));
    expect(await repo.getSession(s.id)).toMatchObject({ status: 'DONE', agentSessionId: null });
    expect(await repo.drainSessionInbox(s.id)).toEqual([]);
    expect(gitlab.notes).toEqual([]);
    expect(run).not.toHaveBeenCalled();
    await dispatchWebhook(pod, reopened);
    expect(run.mock.calls.map(([turn]) => turn.prompt)).toEqual([issue.title + '\n' + issue.description]);
    expect((await repo.getSession(s.id))?.status).toBe('IDLE');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('interrupts a lease using the database clock when the pod reads its DATETIME in a different timezone', async () => {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(1, 42, issue.title);
  await repo.acquireSessionLease(session.id, 'worker', 300);
  const live = (await repo.getSession(session.id))!;
  vi.spyOn(repo, 'getSessionByIssue').mockResolvedValue({ ...live, lockExpiresAt: new Date(Date.now() - 8 * 3600_000) });
  const dir = await mkdtemp(path.join(tmpdir(), 'detent-stop-'));
  try {
    const pod = new SessionOrchestrator(loadConfig({}), repo, await mockGitLab(dir), { run: vi.fn() });
    const stopping = pod.handleUserIntent(1, 42, { userId: 7, username: 'dev', type: 'ABORT' });
    await vi.waitFor(async () => expect(await repo.stopRequested(session.id, 'worker')).toBe(true));
    await repo.releaseSessionLease(session.id, 'worker');
    await stopping;
    expect((await repo.getSession(session.id))?.status).toBe('IDLE');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

it('stops waiting for an approval lease when the original pod resumes coding', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-approval-'));
  try {
    const repo = new InMemoryDetentRepository();
    const s = await repo.getOrCreateSession(1, 42, 'test');
    await repo.acquireSessionLease(s.id, 'original-pod', 30);
    await repo.updateSessionState(s.id, { status: 'WAITING_TOOL', permissionMode: 'default' });
    const approval = await repo.createApprovalRequest(s.id, 'TOOL_USE', 'release', {});
    await repo.updateApprovalNoteId(approval.id, 6);
    const runner = { run: vi.fn() };
    const pod = new SessionOrchestrator(loadConfig({}), repo, await mockGitLab(root), runner);
    const acquire = vi.spyOn(repo, 'acquireSessionLease');
    const handling = dispatchWebhook(pod, note('/approve'));
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce());
    expect((await repo.getApproval(approval.id))?.status).toBe('PENDING');
    await repo.updateSessionState(s.id, { status: 'CODING' });
    await handling;
    expect(acquire).toHaveBeenCalledOnce();
    expect((await repo.getSession(s.id))?.lockedByPod).toBe('original-pod');
    expect(runner.run).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.each([[1, 333], [300, 15000]])('renews a %is lease every %ims', async (ttl, interval) => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-heartbeat-'));
  try {
    const gitlab = await mockGitLab(root);
    const repo = new InMemoryDetentRepository();
    const s = await repo.getOrCreateSession(1, 42, 'test');
    const renew = vi.spyOn(repo, 'renewSessionLease');
    const stopRequested = vi.spyOn(repo, 'stopRequested');
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    vi.spyOn(repo, 'listActiveWorktrees').mockImplementationOnce(async () => {
      await hold;
      return [];
    });
    const config = { ...loadConfig({}), leaseTtlSeconds: ttl };
    const pod = new SessionOrchestrator(config, repo, gitlab, { run: vi.fn() });
    vi.useFakeTimers();
    gitlab.getIssue.mockResolvedValueOnce({ ...issue, state: 'closed', labels: [] }).mockResolvedValueOnce({ ...issue, state: 'closed', labels: [] });
    const closing = pod.handleIssueClosed(1, 42);
    try {
      await vi.advanceTimersByTimeAsync(interval - 1);
      expect(renew).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(renew).toHaveBeenCalledWith(s.id, expect.any(String), ttl);
      expect(stopRequested).toHaveBeenCalledOnce();
    } finally {
      release();
      await closing;
      expect((await repo.getSession(s.id))?.status).toBe('DONE');
    }
  } finally {
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
});

it('applies turn profiles and approval hooks across pods and resumes under the existing lease', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-extension-'));
  try {
    const repo = new InMemoryDetentRepository();
    const gitlab = await mockGitLab(root);
    const config = loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') });
    const canApprove = vi.fn(async ({ userId }: { userId: number }) => userId === 8);
    const hooks = { onTurnCompleted: vi.fn() };
    const onEvent = vi.fn();
    const execute = vi.fn(async () => 'done');
    const extensions: DetentExtensions = {
      hooks, interaction: { onEvent }, async resolveTurnProfile({ session, repo: repository, gitlab: client }) {
        expect(repository).toBe(repo);
        const issue = await client.getIssue(session.hubProjectId, session.hubIssueIid);
        if (!issue.labels.includes('review')) return {};
        return {
          extraSystemPrompt: 'Follow the issue checklist.', enabledExtensionTools: ['sample'], disableBash: true, canApprove,
        };
      },
      tools: [{ name: 'sample', description: 'sample', schema: {}, policy: 'write' as const, execute }],
    };
    const history: string[] = [];
    const runner = { run: vi.fn(async (t: TurnInput) => {
      const file = transcriptPath(t.sandbox.agentHome, t.sandbox.workspaceRoot, t.session.agentSessionId!);
      if (t.resume) history.push(await readFile(file, 'utf8'));
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, JSON.stringify({ type: 'assistant', prompt: t.prompt }) + '\n');
      if (t.session.permissionMode === 'default') {
        if (!t.prompt.includes('执行结果（JSON）')) await t.gate.invokeExtension('mcp__detent__sample', {});
      }
      else await t.gate.canUseTool('ExitPlanMode', { plan: t.prompt });
      return t.prompt;
    }) };
    const podA = new SessionOrchestrator(config, repo, gitlab, runner, extensions);
    const podB = new SessionOrchestrator({ ...config, podId: 'pod-B' }, repo, gitlab, runner, extensions);
    await repo.getOrCreateSession(1, 42, issue.title);
    await dispatchWebhook(podA, note('/plan'));
    expect(gitlab.getIssue).toHaveBeenCalledWith(1, 42);
    const session = (await repo.getSessionByIssue(1, 42))!;
    const plan = (await repo.getLatestPendingApproval(session.id))!;
    const skip = vi.fn(async () => false);
    await podB.resumeSession(session.id, 'external', { permissionMode: 'default', beforeRun: skip });
    expect(skip).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      status: 'WAITING_PLAN', permissionMode: 'plan', lockedByPod: expect.stringContaining('pod-B/'),
    }));
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_PLAN', permissionMode: 'plan', lockedByPod: null });
    expect(runner.run).toHaveBeenCalledTimes(1);
    await expect(podB.resumeSession(session.id, 'external', { permissionMode: 'default' })).rejects.toThrow('approval');
    await dispatchWebhook(podB, note('/approve'));
    expect(await repo.getApproval(plan.id)).toMatchObject({ status: 'PENDING' });
    expect(canApprove).toHaveBeenCalledWith({
      projectId: 1, userId: 7, username: 'dev', approvalType: 'PLAN', toolName: 'Plan', toolInput: {},
    });
    const authorized = { ...actor, id: 8, username: 'reviewer' };
    const coding = dispatchWebhook(podB, note('/approve', authorized));
    await vi.waitFor(async () => {
      expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ toolName: 'sample' });
    });
    await dispatchWebhook(podB, note('/reject'));
    expect(execute).not.toHaveBeenCalled();
    expect(canApprove).toHaveBeenLastCalledWith({
      projectId: 1, userId: 7, username: 'dev', approvalType: 'TOOL_USE', toolName: 'sample', toolInput: {},
    });
    await dispatchWebhook(podB, note('/approve', authorized));
    await coding;
    await dispatchWebhook(podB, note('/approve', authorized));
    expect(execute).toHaveBeenCalledOnce();
    expect(onEvent.mock.calls.filter(([e]) => e.type === 'interaction.resolved')).toHaveLength(2);
    expect(runner.run.mock.calls.at(-1)![0].prompt).toContain('执行结果（JSON）：\n"done"');
    expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'interaction.resolved',
      ticket: expect.objectContaining({ sessionId: session.id, toolName: 'sample' }),
      resolution: expect.objectContaining({ status: 'approved', actorUsername: 'reviewer', source: 'GitLab' }) }));

    await repo.acquireSessionLease(session.id, 'busy', 30);
    await expect(podA.resumeSession(session.id, 'external', { beforeRun: skip })).rejects.toBeInstanceOf(SessionBusy);
    expect(skip).toHaveBeenCalledOnce();
    expect(runner.run).toHaveBeenCalledTimes(3);
    await repo.releaseSessionLease(session.id, 'busy');
    await podA.resumeSession(session.id, 'external', { permissionMode: 'plan', beforeRun: async () => true });
    const turn = runner.run.mock.calls[3][0];
    expect(turn).toMatchObject({
      prompt: 'external', resume: true, systemPrompt: expect.stringContaining('Follow the issue checklist.'),
      session: { agentSessionId: session.agentSessionId, permissionMode: 'plan' },
    });
    expect(history[1]).toContain('实施方案已获批准');
    expect(hooks.onTurnCompleted).toHaveBeenCalledTimes(3);
    expect(hooks.onTurnCompleted).toHaveBeenLastCalledWith(
      expect.objectContaining({ id: session.id, lastMessageSeq: 4, status: 'WAITING_PLAN' }), 'external',
    );
    expect((await repo.getSession(session.id))?.lockedByPod).toBeNull();
    expect(await readdir(config.ephemeralRoot)).toEqual(['.repo-cache']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('publishes readonly results directly and includes extension status before approval information', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-readonly-'));
  try {
    const repo = new InMemoryDetentRepository();
    const gitlab = await mockGitLab(root);
    const run = vi.fn(async (_turn: TurnInput) => 'Inspection complete');
    const app = new SessionOrchestrator(loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') }), repo, gitlab,
      { run }, {
        resolveTurnProfile: () => ({ readonly: true }),
        renderStatusExtra: async s => 'Review for #' + s.hubIssueIid,
      });
    await app.handleIssueOpened(opened);
    const s = (await repo.getSessionByIssue(1, 42))!;
    expect(s.status).toBe('IDLE');
    expect(await repo.getLatestApproval(s.id)).toBeNull();
    expect(gitlab.notes.at(-1)).toContain('Inspection complete');
    await dispatchWebhook(app, note('/status'));
    expect(gitlab.notes.at(-1)).toBe('💤 **待命** · 直接回复即可继续\n\nReview for #42');
    await repo.createSessionWatches([{ sessionId: s.id, groupId: null, waitMode: 'any', watchKind: 'merge_request',
      targetProjectId: 2, resourceIid: 1, refName: null, targetStates: ['merged'], reason: '等待评审',
      nextCheckAt: new Date(), expiresAt: new Date(Date.now() + 60000) }]);
    await dispatchWebhook(app, note('/status'));
    expect(gitlab.notes.at(-1)?.split('\n')[0]).toBe('⏳ **等待外部条件** · 正在监听关联资源，条件达成后自动继续');
    expect(gitlab.notes.at(-1)).toContain('等待评审');
    await app.resumeSession(s.id, 'Inspect the latest revision.');
    expect(run.mock.lastCall?.[0].systemPrompt).toMatch(/2!1.*merged.*源分支更新后继续有效/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('renders live Hub help before session creation and preserves pending approvals', async () => {
  const config = loadConfig({});
  const client = new GitLabClient(config);
  const repo = new InMemoryDetentRepository();
  const run = vi.fn();
  const permit = vi.spyOn(client, 'hasApprovalPermission').mockResolvedValue(false);
  const reply = vi.spyOn(client, 'createIssueNote').mockResolvedValue({ id: 99 });
  const skill = (id: string) => ({ id, path: 'skills/' + id + '/SKILL.md', name: 'SKILL.md', type: 'blob' as const });
  vi.spyOn(client, 'listRepositoryTree').mockResolvedValue([skill('code'), skill('setup')]);
  vi.spyOn(client, 'getRepositoryFile').mockImplementation(async (_, file) => file === 'capabilities.json'
    ? JSON.stringify({ missing: { type: 'mcp', enabled: false } })
    : '---\nname: ' + file.split('/')[1] + '\ndescription: 示例任务\n---\n操作步骤');
  const worker = new SessionOrchestrator(config, repo, client, { run }, {
    capabilities: [{ name: 'sample', enabled: true, tools: [] }],
  });
  await dispatchWebhook(worker, note('/help'));
  expect(reply).not.toHaveBeenCalled();
  permit.mockResolvedValue(true);
  await dispatchWebhook(worker, note('/help'));
  const guide = reply.mock.calls[0][2];
  for (const field of ['`skills/code/SKILL.md` | 示例任务', '`skills/setup/SKILL.md` | 示例任务', '`sample` · ✅ 已就绪', '`missing` · ⚪ 未开通', '/abort'])
    expect(guide).toContain(field);
  expect(await repo.getSessionByIssue(1, issue.iid)).toBeNull();
  const s = await repo.getOrCreateSession(1, issue.iid, 'pending');
  const pending = await repo.createApprovalRequest(s.id, 'PLAN', 'Plan', {});
  await dispatchWebhook(worker, note('/help'));
  expect(await repo.getSession(s.id)).toEqual({ ...s, status: 'WAITING_PLAN' });
  expect(await repo.getLatestPendingApproval(s.id)).toMatchObject({ id: pending.id, status: 'PENDING' });
  expect(run).not.toHaveBeenCalled();
});

it('resumes a vote received while the publishing worker still holds a coding lease', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-early-vote-'));
  try {
    const repo = new InMemoryDetentRepository();
    const s = await repo.getOrCreateSession(1, 42, 'test');
    await repo.acquireSessionLease(s.id, 'publisher', 30);
    await repo.updateSessionState(s.id, { status: 'CODING', permissionMode: 'default' });
    const input = { questions: [{ question: 'Which branch?' }] };
    const card = await repo.createApprovalRequest(s.id, 'ASK_USER', 'AskUserQuestion', input);
    await repo.updateApprovalNoteId(card.id, 7);
    const run = vi.fn(async (turn: TurnInput) => {
      expect(turn.prompt).toContain('Which branch?');
      return 'done';
    });
    const pod = new SessionOrchestrator(loadConfig({ EPHEMERAL_ROOT: path.join(root, 'turns') }), repo, await mockGitLab(root), { run });
    const acquire = vi.spyOn(repo, 'acquireSessionLease');
    const vote = dispatchWebhook(pod, emoji(7));
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledTimes(2), { timeout: 2000 });
    await repo.updateSessionState(s.id, { status: 'WAITING_TOOL' });
    await repo.releaseSessionLease(s.id, 'publisher');
    await vote;
    expect(run).toHaveBeenCalledOnce();
    expect(await repo.getLatestApproval(s.id)).toMatchObject({ id: card.id, status: 'APPROVED' });
    expect(await repo.getSession(s.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('publishes a plan card after a clarification in an explicit planning turn', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-plan-answer-'));
  try {
    const repo = new InMemoryDetentRepository();
    const session = await repo.getOrCreateSession(1, 42, issue.title);
    const gitlab = await mockGitLab(root);
    const run = vi.fn<(turn: TurnInput) => Promise<string>>()
      .mockImplementationOnce(async t => {
        expect(t.prompt).toContain('@dev:');
        expect(t.systemPrompt).toContain('当前发言人：@dev');
        await t.gate.canUseTool('AskUserQuestion', { questions: [{ question: '选择哪个目标分支？' }] });
        throw Error('Expected a cold hold');
      })
      .mockImplementationOnce(async t => { await t.gate.canUseTool('ExitPlanMode', { plan: '核对目标分支，提交变更后验证流水线。' }); return ''; });
    const pod = new SessionOrchestrator(loadConfig({ EPHEMERAL_ROOT: root }), repo, gitlab, { run });
    await dispatchWebhook(pod, note('/plan'));
    expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ approvalType: 'ASK_USER' });
    await dispatchWebhook(pod, note('使用产品分支'));
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_PLAN', permissionMode: 'plan', lockedByPod: null });
    expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ approvalType: 'PLAN', status: 'PENDING' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('accepts only an authorized answer after the question has been published', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-early-answer-'));
  try {
    const repo = new InMemoryDetentRepository();
    const gitlab = await mockGitLab(root);
    const original = await repo.getOrCreateSession(1, 42, issue.title);
    const previous = await repo.createApprovalRequest(original.id, 'PLAN', 'Plan', {});
    await repo.updateSessionState(original.id, { status: 'CODING' });
    const published = await gitlab.createIssueNote(1, 42, '旧方案');
    await repo.updateApprovalNoteId(previous.id, published.id);
    const question = { questions: [{ question: '哪个分支？' }] };
    const run = vi.fn<(turn: TurnInput) => Promise<string>>();
    const pod = new SessionOrchestrator(loadConfig({ EPHEMERAL_ROOT: root }), repo, gitlab, { run });
    run.mockImplementationOnce(async t => {
      await t.gate.canUseTool('AskUserQuestion', question);
      throw Error('Expected a cold hold');
    }).mockImplementationOnce(async t => {
      expect(t.systemPrompt).toMatch(/工单发起人：@requester[\s\S]*当前发言人：@dev/);
      expect(t.prompt).toContain('审批说明：产品分支');
      expect(await t.gate.canUseTool('AskUserQuestion', question)).toEqual({
        behavior: 'allow', updatedInput: { ...question, answers: { '哪个分支？': '产品分支' } },
      });
      return '收到';
    });
    await pod.handleIssueOpened(opened);
    for (const [id, username, comment] of [[93, 'outsider', '危险分支'], [actor.id, actor.username, '产品分支']] as const)
      await pod.handleUserIntent(1, 42, { type: 'PROMPT', userId: id, username, comment });
    const session = (await repo.getSessionByIssue(1, 42))!;
    expect(session).toMatchObject({ status: 'IDLE', lockedByPod: null });
    expect(await repo.getLatestApproval(session.id)).toMatchObject({ status: 'APPROVED', decidedBy: 'dev', decisionComment: '产品分支' });
    expect(await repo.drainSessionInbox(session.id)).toEqual([]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(await repo.getApproval(previous.id)).toMatchObject({ status: 'EXPIRED' });
    expect(gitlab.notes[published.id - 1]).toContain('⏹️ **已失效** · 已被新审批替代');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('changes Issue approval mode only for an authorized Hub actor and keeps the pending card', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-mode-'));
  try {
    const repo = new InMemoryDetentRepository();
    const session = await repo.getOrCreateSession(1, 42, issue.title);
    const card = await repo.createApprovalRequest(session.id, 'TOOL_USE', 'release', {});
    await repo.updateSessionState(session.id, { status: 'WAITING_TOOL' });
    const gitlab = { ...await mockGitLab(root),
      hasApprovalPermission: async (_project: number, id: number, level = 30) => (id === 8 ? 40 : id === 6 ? 20 : 30) >= level,
      getRepositoryFile: async () => JSON.stringify({ version: 1, users: [{ id: 'ops', roles: ['prod_approver'], gitlab: { username: 'ops' } }] }),
    };
    const run = vi.fn();
    const pod = new SessionOrchestrator(loadConfig({}), repo, gitlab, { run });
    for (const [id, username, mode, expected] of [
      [6, 'guest', 'ask', 'auto'], [7, 'dev', 'ask', 'ask'],
      [7, 'dev', 'auto', 'auto'],
    ] as const) {
      await dispatchWebhook(pod, note('@bot /mode ' + mode, { ...actor, id, username }));
      expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_TOOL', approvalMode: expected });
    }
    for (const [mode, boundary] of Object.entries({
      ask: '所有受控操作与本地命令均需人工在审批卡确认。',
      auto: '非生产受控写通过硬门禁后自动记账执行，生产环境与人工门禁仍需人工审批。',
    })) expect(gitlab.notes).toContain('本会话的外部操作审批模式已切换为 `' + mode + '`。' + boundary);
    expect((await repo.getLatestPendingApproval(session.id))?.id).toBe(card.id);
    expect(run).not.toHaveBeenCalled();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('downgrades a running auto turn when a lower-privilege member steers it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-steer-mode-'));
  try {
    const gitlab = await mockGitLab(root);
    const repo = new InMemoryDetentRepository();
    const session = await repo.getOrCreateSession(1, 42, issue.title);
    await repo.updateSessionState(session.id, { approvalMode: 'auto' });
    const writes: unknown[] = [];
    const run = async ({ gate, drainInbox }: TurnInput) => {
      const tool = 'mcp__detent__publish';
      await gate.invokeExtension(tool, { revision: 1 });
      await dispatchWebhook(pod, note('publish my change', { ...actor, id: 9, username: 'guest' }));
      await drainInbox!();
      await gate.invokeExtension(tool, { revision: 2 });
      return 'done';
    };
    const pod = new SessionOrchestrator(loadConfig({ EPHEMERAL_ROOT: root }), repo, gitlab, { run }, {
      tools: [{ name: 'publish', description: 'Publish revision', policy: 'write', schema: { revision: z.number().int() },
        execute: async args => writes.push(args.revision) }],
    });
    await pod.handleIssueOpened(opened);
    expect(writes).toEqual([1]);
    expect(await repo.getLatestPendingApproval(session.id)).toMatchObject({ toolName: 'publish', toolInput: { revision: 2 } });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('flushes the last tool result on pod shutdown and leaves the interrupted turn recoverable', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-shutdown-note-'));
  try {
    const gitlab = await mockGitLab(root);
    const repo = new InMemoryDetentRepository();
    let started!: () => void;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const pod = new SessionOrchestrator(loadConfig({ EPHEMERAL_ROOT: root }), repo, gitlab, {
      async run({ controller, progress }) {
        const step = { id: 'read', name: 'Read', input: 'README.md' };
        progress({ ...step, result: '⏳ 执行中…' });
        started();
        await new Promise(resolve => controller.signal.addEventListener('abort', resolve, { once: true }));
        progress({ ...step, result: '⚠️ 轮次已中断' });
        throw controller.signal.reason;
      },
    });
    const work = pod.handleIssueOpened(opened);
    await ready;
    pod.beginShutdown();
    await expect(work).rejects.toThrow('服务正在停止');
    expect(gitlab.notes[0]).toContain('⚠️ 轮次已中断');
    expect(gitlab.notes[0]).not.toContain('⏳ 执行中…');
    const session = await repo.getSessionByIssue(1, 42);
    expect(session?.lockedByPod).toBeTruthy();
    expect(session?.status).toBe('CODING');
  } finally { await rm(root, { recursive: true, force: true }); }
});

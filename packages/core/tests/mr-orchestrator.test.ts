import { pipelineTarget } from './watch-fixture.js';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { Watchdog } from '../src/orchestrator/watchdog.js';
import { git } from '../src/workspace/ephemeral-sandbox.js';
import { bot, note, opened, setup, user } from './mr-fixture.js';

const pipeline = (id: number, status = 'failed', sha = 'head') => ({
  object_kind: 'pipeline', project: { id: 2, path_with_namespace: 'org/app' }, user,
  object_attributes: { id, ref: 'feature', status, sha },
});
const emoji = (id: number, name: string, actor = user) => ({
  object_kind: 'emoji', project_id: 2, user: actor, note: { noteable_type: 'MergeRequest' },
  object_attributes: { awardable_type: 'Note', awardable_id: id, action: 'award', name },
});

it('resumes matching open Issues once on a skipped pipeline, preserving parked and closed sessions across redelivery', async () => {
  const { repo, send, issueWorker, runIssue } = await setup();
  const [first, second, closed] = await Promise.all([20, 21, 22].map(i => repo.getOrCreateSession(1, i, 'release')));
  await repo.updateSessionState(first.id, { status: 'IDLE', permissionMode: 'default' });
  await repo.updateSessionState(second.id, { status: 'WAITING_TOOL' });
  await repo.createSessionWatches([pipelineTarget(closed.id, 2, 50, 'feature')]);
  await repo.updateSessionState(closed.id, { status: 'DONE' });
  const wake = vi.spyOn(issueWorker, 'wakeSession');
  await repo.createSessionWatches([pipelineTarget(first.id, 2, 50, 'other-ref')]);
  const [byRef] = await repo.createSessionWatches([pipelineTarget(second.id, 2, null, 'feature')]);
  await repo.createSessionWatches([pipelineTarget(first.id, 2, 49, 'feature')]);
  await repo.createSessionWatches([pipelineTarget(second.id, 3, null, 'feature')]);
  await send(pipeline(50, 'running'));
  expect(await repo.drainSessionInbox(first.id)).toEqual([]);
  const skipped = pipeline(50, 'skipped');
  const hook = { ...skipped, user: bot, merge_request: { iid: 2, target_project_id: 3 },
    object_attributes: { ...skipped.object_attributes, url: 'https://git/org/app/-/pipelines/50?token=test-secret' } };
  await Promise.all([send(hook), send(hook)]);
  expect(wake.mock.calls.map(([s]) => s.id).sort()).toEqual([first.id, second.id].sort());
  const message = /Verify the pipeline result.*pipeline org\/app.*skipped/;
  expect(runIssue).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    session: expect.objectContaining({ id: first.id }), prompt: expect.stringMatching(message),
  }));
  expect(await repo.drainSessionInbox(first.id)).toEqual([]);
  expect(await repo.drainSessionInbox(closed.id)).toEqual([]);
  for (const session of [first, second])
    expect((await repo.listSessionWatches(session.id)).map(w => w.status)).toEqual(['RESOLVED', 'PENDING']);
  const rows = await repo.drainSessionInbox(second.id);
  expect(rows).toMatchObject([{ eventId: expect.stringContaining('watch:' + byRef.id + ':'), sourceKind: 'system' }]);
  expect(rows[0].content).toMatch(message);
});

it('opens or wakes an Issue only for a new bot assignment by a Hub member', async () => {
  const { repo, send, runIssue } = await setup();
  const attrs = { iid: 71, action: 'update', state: 'opened', title: 'Investigate', description: 'Check deployment' };
  const assigned = { object_kind: 'issue', project: { id: 1 }, user, object_attributes: attrs, assignees: [bot],
    changes: { assignees: { previous: [user], current: [user, bot] } } };
  await send({ ...assigned, changes: {} });
  await send({ ...assigned, changes: { assignees: { previous: [bot.id], current: [bot] } } });
  await send({ ...assigned, project: { id: 3 } });
  await send({ ...assigned, user: { id: 41, username: 'guest' } });
  expect(await repo.getSessionByIssue(1, 71)).toBeNull();
  await send(assigned);
  const session = (await repo.getSessionByIssue(1, 71))!;
  expect(runIssue.mock.calls[0][0].prompt).toContain('Check deployment');
  for (const status of ['IDLE', 'FAILED', 'WAITING_TOOL', 'WAITING_PLAN', 'DONE'] as const) {
    await repo.updateSessionState(session.id, { status });
    await send(assigned);
  }
  expect(runIssue).toHaveBeenCalledTimes(3);
  expect(await repo.drainSessionInbox(session.id)).toEqual([]);
});

it('requires new assignment on updates and target membership on all human triggers', async () => {
  const { gitlab, run, send, session } = await setup();
  const update = { ...opened, object_attributes: { ...opened.object_attributes, action: 'update' } };
  for (const changes of [{ title: { previous: 'a', current: 'b' } }, { labels: {} },
    { assignees: { previous: [bot], current: [bot] } }]) {
    expect((await send({ ...update, changes })).statusCode).toBe(202);
  }
  expect((await send({ ...update, changes: { assignees: { previous: [bot], current: [] } } })).statusCode).toBe(202);
  expect(await session()).toBeNull();
  const add = { ...update, changes: { assignees: { previous: [], current: [bot] } } };
  for (const payload of [opened, add, note('@bot fix')]) await send({ ...payload, user: { id: 3, username: 'reporter' } });
  expect(await session()).toBeNull();
  await send(add);
  expect(run).toHaveBeenCalledOnce();
  expect(gitlab.hasApprovalPermission).toHaveBeenCalledWith(2, 3);
});

it('handles a mention on an unassigned MR once and ignores reviewer-only, system, edited and closed notes', async () => {
  const { mr, gitlab, run, post, drain, send } = await setup();
  mr.assignees = [];
  await send({ ...note('thanks'), reviewers: [bot] });
  await send(note('quoted `@bot`'));
  for (const payload of [note('@bot', { system: true }), note('@bot', { action: 'update' }),
    { ...note('@bot'), merge_request: { iid: 1, state: 'merged' } }]) {
    expect((await send(payload)).statusCode).toBe(202);
  }
  mr.state = 'closed';
  await send(note('@bot check'));
  mr.state = 'opened';
  expect(run).not.toHaveBeenCalled();
  const id = randomUUID();
  await post(note('@bot check'), id);
  await post(note('@bot check'), id);
  await drain();
  expect(run.mock.calls.map(([t]) => t.prompt)).toEqual(['@dev: check']);
  await send(note('thanks'));
  expect(run).toHaveBeenCalledOnce();
  expect(mr.assignees).toEqual([]);
  expect(gitlab.createMergeRequest).not.toHaveBeenCalled();
});

it('deduplicates bot CI, checks live SHA and ownership, escalates to both resources, and resets the budget', async () => {
  const { mr, repo, run, gitlab, send, session, link, config } = await setup();
  const hub = await link();
  config.mrMaxAutoFixAttempts = 1;
  await send(pipeline(1, 'failed', 'stale'));
  expect(await session()).toBeNull();
  expect(await repo.findMergeRequest(2, 1)).toMatchObject([{ latestPipelineId: 1, latestPipelineStatus: 'failed' }]);
  await send(pipeline(2));
  await send(pipeline(2));
  expect(run).toHaveBeenCalledOnce();
  expect(await session()).toMatchObject({ status: 'IDLE', autoFixAttempts: 1, lastFailedPipelineId: 2 });
  await send(note('/approve')); // A vote without a pending card must not replenish the repair budget.
  await send(pipeline(3));
  await send(pipeline(3));
  expect(run).toHaveBeenCalledOnce();
  expect(gitlab.createIssueNote).toHaveBeenCalledExactlyOnceWith(1, hub.hubIssueIid, expect.stringContaining('人工检查'));
  expect(gitlab.createMergeRequestNote).toHaveBeenCalledWith(2, 1, expect.stringContaining('人工检查'));
  expect(await session()).toMatchObject({ autoFixAttempts: 1, lastFailedPipelineId: 3 });
  await send({ ...pipeline(4, 'success'), merge_request: { iid: 1 } });
  expect((await session()).autoFixAttempts).toBe(0);
  await send(pipeline(5));
  await send(note('thanks for looking'));
  expect((await session()).autoFixAttempts).toBe(0);
  mr.assignees = [];
  await send(pipeline(6));
  expect(gitlab.createIssueNote).toHaveBeenLastCalledWith(1, 21, expect.stringContaining('Pipeline #6 failed'));
  expect(run).toHaveBeenCalledTimes(3);
});

it('honors first matching ignore, notify, run and semantic rules, including branch failures without an MR', async () => {
  const { mr, config, gitlab, run, send, decide, onEvent, repo } = await setup();
  mr.assignees = [];
  const policy = (rule: object) => gitlab.getRepositoryFile.mockResolvedValue(JSON.stringify({ version: 1, rules: [
    { event: 'pipeline', ...rule }, { event: 'pipeline', action: 'run' }] }));
  mr.assignees = [bot];
  policy({ action: 'ignore', ownership: 'assigned' });
  await send(pipeline(7));
  expect(run).not.toHaveBeenCalled();
  policy({ action: 'notify', notifyTarget: 'resource' });
  await send(pipeline(8));
  expect(onEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'notification.published', category: 'alert', spec: expect.objectContaining({ title: expect.stringContaining(mr.web_url) }) }));
  mr.assignees = [];
  policy({ action: 'run', maxAutoFixAttempts: 0 });
  await send(pipeline(9));
  expect(gitlab.createMergeRequestNote).toHaveBeenCalledWith(2, 1, expect.stringContaining('人工检查'));
  policy({ action: 'semantic', allowedActions: ['run'], promptHint: 'Assess CI' });
  await send(pipeline(10));
  expect(decide).toHaveBeenCalledOnce();
  expect(run).toHaveBeenCalledOnce();
  gitlab.listOpenMergeRequestsByBranch.mockResolvedValue([]);
  const main = { ...pipeline(11), object_attributes: { ...pipeline(11).object_attributes, ref: 'main' } };
  policy({ branch: 'main', action: 'notify', notifyTarget: 'hub_issue', hubIssueLabel: 'ci' });
  await send(main);
  expect(gitlab.createIssue).toHaveBeenCalledWith(config.gitlabHubProjectId, expect.objectContaining({ labels: ['ci'] }));
  policy({ branch: 'main', action: 'run' });
  await send({ ...main, object_attributes: { ...main.object_attributes, id: 12 } });
  expect(await repo.getSessionByIssue(config.gitlabHubProjectId, 12)).toMatchObject({ status: 'IDLE' });
  expect(vi.mocked(gitlab.getRepositoryFile).mock.calls.filter(call => (call as unknown[])[1] === 'events.json')).toHaveLength(6);
});

it('checks fork write permission and uses read-only suggestions while retaining the diff and pipeline tools', async () => {
  const { mr, gitlab, repo, send, run, session } = await setup();
  mr.source_project_id = 3;
  run.mockImplementationOnce(async t => {
    const [tree] = await repo.listActiveWorktrees(t.session.id);
    expect(tree.targetProjectId).toBe(3);
    expect(t.systemPrompt).toContain('此 Fork 只读');
    expect(t.systemPrompt).toContain('GitLab MR org/project2 (#2)!1');
    expect(await t.gate.canUseTool('Bash', { command: 'git status' })).toMatchObject({ behavior: 'deny' });
    for (const [name, input] of [['Edit', { file_path: 'a' }], ['detent_commit_and_push', {}], ['mcp__detent__detent_sync_target_branch', {}]] as const)
      expect(await t.gate.preflight(name, input)).toMatchObject({ behavior: 'deny' });
    await expect(t.gate.invokeExtension('mcp__detent__detent_commit_and_push', { directory_name: tree.directoryName, commit_message: 'bad' })).rejects.toThrow('只读');
    expect(await t.gate.preflight('mcp__detent__detent_get_mr_diff', {})).toMatchObject({ behavior: 'allow' });
    expect(await t.gate.preflight('mcp__detent__detent_get_pipeline_job_log', {})).toMatchObject({ behavior: 'allow' });
    return 'Suggested patch';
  });
  await send(opened);
  expect((await session()).status).toBe('IDLE');
  expect(gitlab.hasApprovalPermission).toHaveBeenCalledWith(3, bot.id, 30);
  expect(gitlab.updateMergeRequestNote).toHaveBeenCalledWith(2, 1, expect.any(Number), expect.stringMatching(/^Suggested patch\n\n> 💡/));
});

it.each([true, false])('binds MR emoji decisions to the note and resumes with its outcome (approved=%s)', async approved => {
  const { run, gitlab, repo, post, send, session } = await setup();
  const input = { questions: [{ question: 'Which file?' }] };
  run.mockImplementationOnce(async t => {
    await t.gate.canUseTool('AskUserQuestion', input);
    throw Error('expected question');
  }).mockResolvedValueOnce('Answered');
  await send(opened);
  const s = await session();
  expect(s.status).toBe('WAITING_TOOL');
  const card = (await repo.getLatestPendingApproval(s.id))!;
  expect(gitlab.createMergeRequestNote).toHaveBeenCalledWith(2, 1, expect.stringContaining('Which file?'));
  // A guessed card, a removal, and a reporter's vote cannot resolve this request.
  await post(emoji(card.gitlabNoteId! + 1, 'thumbsup'));
  await post(emoji(card.gitlabNoteId!, 'thumbsup', { id: 3, username: 'reporter' }));
  await post({ ...emoji(card.gitlabNoteId!, 'thumbsup'), object_attributes: { ...emoji(card.gitlabNoteId!, 'thumbsup').object_attributes, action: 'revoke' } });
  expect(await repo.getLatestPendingApproval(s.id)).toMatchObject({ id: card.id });
  await send(emoji(card.gitlabNoteId!, approved ? 'thumbsup' : 'thumbsdown'));
  expect(await repo.getApproval(card.id)).toMatchObject({ status: approved ? 'APPROVED' : 'REJECTED', decidedBy: user.username });
  expect(run.mock.lastCall?.[0].prompt).toContain(approved ? 'APPROVED' : 'REJECTED');
  expect(run).toHaveBeenCalledTimes(2);
  expect((await session()).status).toBe('IDLE');
  expect(gitlab.syncIssueStatusLabel).not.toHaveBeenCalled();
});

it('accepts an authorized plain-text MR answer to the pending question and resumes in the discussion', async () => {
  const { gitlab, repo, run, send, session, onEvent } = await setup();
  gitlab.getRepositoryFile.mockImplementation(async (project, file, ref) => project === 1 && ref === 'main' && file === 'users.json'
    ? JSON.stringify({ version: 1, users: [{ id: 'committer', gitlab: { username: 'alice' } }] }) : null);
  const questions = [{ question: 'Target branch?' }];
  run.mockImplementationOnce(async turn => {
    await turn.gate.canUseTool('AskUserQuestion', { questions, recipient: ['@Alice', 'alice', 'user:owner', 'group:qa', 'role:reviewer'] });
    return 'question';
  }).mockImplementationOnce(async turn => {
    expect(turn.prompt).toContain('审批说明：main');
    const retry = { questions, metadata: { origin: 'retry' } };
    expect(await turn.gate.canUseTool('AskUserQuestion', retry)).toEqual({
      behavior: 'allow', updatedInput: { ...retry, answers: { 'Target branch?': 'main' } },
    });
    return '已确认 main';
  });
  await send(opened);
  const s = await session();
  const pending = (await repo.getLatestPendingApproval(s.id))!;
  expect(onEvent.mock.calls.find(([e]) => e.type === 'interaction.opened')?.[0].spec.recipientRefs)
    .toEqual(['user:committer', 'user:owner', 'group:qa', 'role:reviewer']);
  expect(gitlab.createMergeRequestNote).toHaveBeenCalledWith(2, 1, expect.stringContaining('@Alice'));
  await send(note('/status', { discussion_id: 'answer' }));
  expect(gitlab.createMergeRequestDiscussionNote).toHaveBeenCalledWith(2, 1, 'answer', expect.stringContaining('💬 **等待你的确认**'));
  await send(note('main', { discussion_id: 'answer' }));
  expect(await repo.getApproval(pending.id)).toMatchObject({ status: 'APPROVED', decisionComment: 'main' });
  expect((await session()).status).toBe('IDLE');
  expect(gitlab.updateMergeRequestDiscussionNote).toHaveBeenCalledWith(2, 1, 'answer', expect.any(Number), '已确认 main');
});

it('handles MR plan, reject, approve, abort, status and reset without touching the same-numbered Hub issue', async () => {
  const { mr, gitlab, repo, run, send, session } = await setup();
  mr.target_project_id = mr.source_project_id = 1;
  const hubIssue = await repo.getOrCreateSession(1, 1, 'independent');
  const command = (body: string) => send({ ...note(body, { discussion_id: 'conversation' }), project: { id: 1 } });
  await send({ ...opened, project: { id: 1 } });
  const s = await session();
  expect(s.id).not.toBe(hubIssue.id);
  run.mockImplementationOnce(async ({ gate }) => {
    await gate.canUseTool('ExitPlanMode', { plan: 'Investigate and add a regression test.' });
    throw Error('Plan submission should suspend the MR turn');
  });
  await command('/plan investigate');
  expect(gitlab.updateMergeRequestDiscussionNote).toHaveBeenCalledWith(1, 1, 'conversation', expect.any(Number),
    expect.stringContaining('Investigate and add a regression test.'));
  expect((await session()).status).toBe('WAITING_PLAN');
  await command('/reject add tests');
  expect(run.mock.lastCall![0].prompt).toContain('add tests');
  expect(await session()).toMatchObject({ status: 'IDLE', permissionMode: 'plan' });
  expect(await repo.getLatestPendingApproval(s.id)).toBeNull();
  expect(gitlab.updateMergeRequestDiscussionNote).toHaveBeenCalledWith(1, 1, 'conversation', expect.any(Number), 'fixed');
  run.mockImplementationOnce(async ({ gate }) => {
    await gate.canUseTool('ExitPlanMode', { plan: 'Add the requested tests.' });
    throw Error('Expected plan approval');
  });
  await command('/plan submit the revised plan');
  await command('/approve');
  expect((await session()).permissionMode).toBe('default');
  await command('/abort');
  await command('/status');
  expect(gitlab.createMergeRequestDiscussionNote).toHaveBeenCalledWith(1, 1, 'conversation', expect.stringContaining('💤 **待命**'));
  await command('/reset');
  expect(await session()).toMatchObject({ status: 'IDLE', permissionMode: 'default', id: s.id });
  expect((await session()).agentSessionId).not.toBe(s.agentSessionId);
  expect(await repo.getSession(hubIssue.id)).toEqual(hubIssue);
});

it.each(['close', 'merge'])('stops an active turn, expires approvals and archives its source worktree on %s', async action => {
  const { repo, run, send, post, session, link, gitlab } = await setup();
  await link();
  run.mockImplementationOnce(async t => new Promise((_resolve, reject) => {
    t.controller.signal.addEventListener('abort', () => reject(t.controller.signal.reason), { once: true });
  }));
  await post(opened);
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  const s = await session();
  const pending = await repo.createApprovalRequest(s.id, 'ASK_USER', 'AskUserQuestion', { questions: [{ question: 'Which branch?' }] });
  await send({ ...opened, object_attributes: { ...opened.object_attributes, action, state: action === 'close' ? 'closed' : 'merged' } });
  expect(await session()).toMatchObject({ status: 'DONE', lockedByPod: null });
  expect(await repo.findWorktree(s.id, 2, 'feature')).toMatchObject({ status: 'ARCHIVED' });
  expect((await repo.getApproval(pending.id))?.status).toBe('EXPIRED');
  await send({ ...note('/status'), merge_request: { iid: 1, state: action === 'close' ? 'closed' : 'merged' } });
  expect(gitlab.createMergeRequestNote).toHaveBeenLastCalledWith(2, 1, '✅ **已完成**');
  expect(run).toHaveBeenCalledOnce();
  if (action === 'close') {
    expect(await repo.findMergeRequest(2, 1)).toMatchObject([{ mrState: 'closed' }]);
    await send({ ...opened, object_attributes: { ...opened.object_attributes, action: 'reopen' } });
    expect(await repo.findWorktree(s.id, 2, 'feature')).toMatchObject({ status: 'ACTIVE' });
    expect((await session()).status).toBe('IDLE');
  }
});

it('recovers an expired MR lease, wakes a stranded inbox and respects pending approvals on watchdog scans', async () => {
  const { repo, run, issueWorker, worker } = await setup();
  const watchdog = new Watchdog(issueWorker, error => { throw error; }, worker);
  const s = await repo.getOrCreateMrSession(2, 1, 'Stranded');
  await repo.acquireSessionLease(s.id, 'old-pod', -1);
  await watchdog.scan();
  expect(run.mock.calls[0][0].prompt).toContain('中断');
  expect(await repo.getSession(s.id)).toMatchObject({ recoveryAttempts: 0, status: 'IDLE' });
  await repo.enqueueSessionInbox({ sessionId: s.id, sourceKind: 'note', content: 'Resume here', eventId: 'missed' });
  await watchdog.scan();
  expect(run.mock.lastCall![0].prompt).toContain('Resume here');
  await repo.updateSessionState(s.id, { status: 'WAITING_PLAN' });
  await repo.enqueueSessionInbox({ sessionId: s.id, sourceKind: 'pipeline', content: 'CI', eventId: 'waiting' });
  await watchdog.scan();
  expect(run).toHaveBeenCalledTimes(2);
});

it.each(['feature', 'main'])('retains the target parent across a cold fork merge and pushes only to fork/%s', async source => {
  const { root, mr, gitlab, repo, send, run, session } = await setup();
  mr.source_project_id = 3;
  mr.source_branch = source;
  gitlab.hasApprovalPermission.mockResolvedValue(true);
  const seed = path.join(root, 'seed');
  await writeFile(path.join(seed, 'tracked'), 'target');
  await git(['commit', '-am', 'target change'], seed, root);
  await git(['push', path.join(root, '2.git'), 'main'], seed, root);
  const parent = await git(['rev-parse', 'HEAD'], seed, root);
  await git(['switch', '-c', 'feature', 'HEAD^'], seed, root);
  await writeFile(path.join(seed, 'fork-change'), 'source');
  await git(['add', 'fork-change'], seed, root);
  await git(['commit', '-m', 'fork change'], seed, root);
  await git(['push', path.join(root, '3.git'), 'feature:' + source], seed, root);
  const s = await repo.getOrCreateMrSession(2, 1, 'review fork');
  await repo.updateSessionState(s.id, { approvalMode: 'ask' });
  run.mockImplementationOnce(async t => {
    await t.gate.invokeExtension('mcp__detent__detent_sync_target_branch', {});
    throw Error('expected sync approval');
  });
  await send(opened);
  expect(await repo.getLatestPendingApproval(s.id)).toMatchObject({ toolName: 'detent_sync_target_branch' });
  run.mockImplementationOnce(async t => {
    expect(t.prompt).toContain('"merged":true');
    const [tree] = await repo.listActiveWorktrees(t.session.id);
    await t.gate.invokeExtension('mcp__detent__detent_commit_and_push', { directory_name: tree.directoryName, commit_message: 'sync target' });
    throw Error('expected push approval');
  });
  await send(note('/approve'));
  const push = (await repo.getLatestPendingApproval(s.id))!;
  expect(push.toolName).toBe('detent_commit_and_push');
  expect(gitlab.createMergeRequestNote).toHaveBeenCalledWith(2, 1, expect.stringContaining(source + ' → 远端 ' + source));
  run.mockImplementationOnce(async t => {
    const head = (await git(['rev-parse', source], path.join(root, '3.git'), root)).trim();
    expect(t.prompt).toContain(JSON.stringify(head));
    return 'synced';
  });
  await send(emoji(push.gitlabNoteId!, 'thumbsup'));
  expect((await session()).status, JSON.stringify(gitlab.updateMergeRequestNote.mock.calls)).toBe('IDLE');
  expect(await git(['show', source + ':tracked'], path.join(root, '3.git'), root)).toBe('target');
  expect(await git(['rev-parse', source + '^2'], path.join(root, '3.git'), root)).toBe(parent);
  expect(await git(['rev-parse', 'main'], path.join(root, '2.git'), root)).toBe(parent);
}, 15000);

it('keeps pending plan approval during CI and revises it on human feedback in the thread', async () => {
  const { run, repo, send, session, gitlab } = await setup();
  await send(opened);
  run.mockImplementation(async ({ gate, prompt }) => {
    await gate.canUseTool('ExitPlanMode', { plan: 'Investigate: ' + prompt });
    throw Error('Expected plan approval');
  });
  await send(note('/plan investigate'));
  const s = await session();
  const first = (await repo.getLatestPendingApproval(s.id))!;
  await send(pipeline(3));
  expect(await repo.getLatestPendingApproval(s.id)).toEqual(first);
  await send(note('Check the parser too', { discussion_id: 'feedback' }));
  expect(await repo.getApproval(first.id)).toMatchObject({ status: 'EXPIRED' });
  expect(run.mock.lastCall![0].prompt).toContain('Check the parser too');
  expect(run.mock.lastCall![0].session.permissionMode).toBe('plan');
  expect(gitlab.updateMergeRequestDiscussionNote).toHaveBeenCalledWith(2, 1, 'feedback', expect.any(Number), expect.stringContaining('方案审批'));
});

it('answers targeted help in place before takeover and keeps the takeover footer on the first note only', async () => {
  const { mr, gitlab, run, send, session } = await setup();
  mr.assignees = [];
  await send(note('/help'));
  await send({ ...note('@bot /help'), user: { id: 1, username: 'guest' } });
  expect(gitlab.createMergeRequestNote).not.toHaveBeenCalled();
  for (const command of ['@bot 帮助', '@bot help', '@bot /help']) {
    await send(note(command, { discussion_id: 'thread' }));
    expect(gitlab.createMergeRequestDiscussionNote).toHaveBeenLastCalledWith(2, 1, 'thread', expect.stringContaining('/reset'));
  }
  mr.assignees = [bot];
  await send(note('/help'));
  expect(gitlab.createMergeRequestNote).toHaveBeenCalledWith(2, 1, expect.stringContaining('移出 Assignee'));
  expect(await session()).toBeNull();
  expect(run).not.toHaveBeenCalled();
  await send(opened);
  expect(gitlab.updateMergeRequestNote).toHaveBeenLastCalledWith(2, 1, expect.any(Number), expect.stringContaining('已接管此 MR'));
  await send(note('/reset'));
  expect(gitlab.updateMergeRequestNote).toHaveBeenLastCalledWith(2, 1, expect.any(Number), 'fixed');
});

it('omits the takeover footer on the first working note of a linked Hub MR', async () => {
  const { link, send, gitlab, run } = await setup();
  await link();
  await send(opened);
  expect(run).toHaveBeenCalledOnce();
  expect(gitlab.createMergeRequestNote).toHaveBeenCalledWith(2, 1, '正在检查 MR…');
  expect(gitlab.updateMergeRequestNote).toHaveBeenLastCalledWith(2, 1, expect.any(Number), 'fixed');
});

it('starts a linked Bot-assigned MR once from the creating Issue turn and leaves human assignments alone', async () => {
  const { mr, repo, gitlab, issueWorker, runIssue, run, worker } = await setup(false);
  Object.assign(mr, { has_conflicts: false, changes_count: '1' });
  mr.head_pipeline.status = 'success';
  gitlab.mergeMergeRequest.mockResolvedValue({ state: 'merged', sha: mr.sha });
  const issue = await repo.getOrCreateSession(1, 25, 'Prepare changes');
  gitlab.createMergeRequest.mockImplementation(async (_project, input) => ({ ...mr,
    iid: input.assignee_ids.includes(bot.id) ? 1 : 2, assignees: input.assignee_ids.map((id: number) => ({ id })) }));
  runIssue.mockImplementationOnce(async turn => {
    const create = (ids?: number[]) => turn.gate.invokeExtension('mcp__detent__detent_create_mr', {
      project: 2, title: mr.title, description: '', source_branch: 'feature', target_branch: 'main', assignee_ids: ids,
    });
    await create([user.id]);
    await create();
    await create(); // GitLab can return the same open MR on retry.
    return 'Linked';
  });
  run.mockImplementationOnce(async turn => {
    await turn.gate.invokeExtension('mcp__detent__detent_merge_mr', {});
    return 'Merged';
  });
  await issueWorker.deliverSystemEvent(issue.id, 'create', 'Prepare MRs', { senderId: user.id, sender: user.username });
  await worker.drain();
  expect((await repo.listSessionMergeRequests(issue.id)).map(m => m.mrIid).sort()).toEqual([1, 2]);
  expect(await repo.getSessionByMr(2, 2)).toBeNull();
  const merged = (await repo.getSessionByMr(2, 1))!;
  expect(merged).toMatchObject({ sessionKind: 'mr', status: 'DONE' });
  expect(await repo.listActiveWorktrees(merged.id)).toEqual([]);
  expect(run).toHaveBeenCalledOnce();
  expect(gitlab.updateMergeRequestNote).toHaveBeenCalledWith(2, 1, expect.any(Number), 'Merged');
});

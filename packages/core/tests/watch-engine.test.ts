import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { GitLabClient, GitLabError } from '../src/gitlab/client.js';
import { createWatchTools, WatchEngine } from '../src/orchestrator/watch-engine.js';
import { Watchdog } from '../src/orchestrator/watchdog.js';
import type { NormalizedGitLabEvent } from '../src/types.js';
import { InMemoryDetentRepository } from './memory-repository.js';

const project = 42;
const reason = 'Verify the release';
const hook = { id: 1, url: 'https://detent.example/webhooks/gitlab', merge_requests_events: false, pipeline_events: true,
  issues_events: true, note_events: true, deployment_events: true, emoji_events: true, tag_push_events: true };
const issue = { id: 17, iid: 1, title: 'Release', description: null, labels: [], state: 'opened' as const };
const mr = { iid: 1, source_project_id: project, target_project_id: project, source_branch: 'feature', target_branch: 'main',
  web_url: 'https://git.example/repo/-/merge_requests/1', title: 'Change', description: null, state: 'opened' as const };
const issueTarget = (iid: number) => ({ kind: 'issue' as const, project, iid });
const mrTarget = { kind: 'merge_request' as const, project, iid: 1 };

async function setup(publicUrl?: string) {
  const config = loadConfig({ DETENT_PUBLIC_URL: publicUrl });
  const gitlab = new GitLabClient(config, async () => { throw Error('Unexpected GitLab request'); });
  vi.spyOn(gitlab, 'getProject').mockResolvedValue({ id: project, path_with_namespace: 'org/repo',
    default_branch: 'main', http_url_to_repo: 'https://git.example/org/repo.git' });
  vi.spyOn(gitlab, 'getIssue').mockResolvedValue(issue);
  vi.spyOn(gitlab, 'getMergeRequest').mockResolvedValue(mr);
  vi.spyOn(gitlab, 'listProjectHooks').mockResolvedValue([hook]);
  vi.spyOn(gitlab, 'createIssueNote').mockResolvedValue({ id: 123 });
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(7, 9, 'Monitor external release');
  const ctx = { session, repo, permissionMode: session.permissionMode, workspaceRoot: '/tmp' };
  const wakeQueuedIssue = vi.fn(async () => {});
  const engine = new WatchEngine({ gitlab, repo, config, wakeQueuedIssue });
  return { engine, gitlab, config, repo, session, ctx, wakeQueuedIssue };
}

function event(kind: string, patch: Partial<NormalizedGitLabEvent> = {}): NormalizedGitLabEvent {
  return { eventId: 'delivery-id', kind, project: { id: project }, summary: 'GitLab ' + kind, raw: {}, ...patch };
}
function closeIssue(iid: number) {
  return event('issue', { action: 'close', issue: { iid, assignees: [] }, summary: 'Closed #' + iid });
}
afterEach(() => vi.useRealTimers());

it.each([[1000, 15000], [30000, 30000], [90000, 60000]])('aligns first reconciliation with watchdog %i', async (interval, expected) => {
  const { engine, ctx, repo, config } = await setup();
  config.watchdogIntervalMs = interval;
  vi.useFakeTimers();
  await engine.registerWatches(ctx, { ...issueTarget(1), reason });
  const [row] = await repo.listSessionWatches(ctx.session.id);
  expect(Number(row.nextCheckAt) - Date.now()).toBe(expected);
});

it('settles MR action-name watches from both merge webhooks and already-closed MRs', async () => {
  const { engine, gitlab, ctx, repo } = await setup();
  const request = { ...mrTarget, on: ['merge', 'close'], reason };
  await engine.registerWatches(ctx, request);
  await engine.handleNormalizedEvent(event('merge_request', { action: 'merge', mr: { iid: 1, assignees: [] } }));
  expect(await repo.drainSessionInbox(ctx.session.id)).toHaveLength(1);
  vi.mocked(gitlab.getMergeRequest).mockResolvedValue({ ...mr, state: 'closed' });
  expect(await engine.registerWatches(ctx, request)).toEqual({ alreadySatisfied: true, results: ['42!1 · closed'] });
});

it('rejects unreachable pipeline states before persisting a watch group', async () => {
  const { engine, gitlab, ctx, repo } = await setup();
  const pipeline = { kind: 'pipeline' as const, project, iid: 15 };
  await expect(engine.registerWatches(ctx, { targets: [issueTarget(1), { ...pipeline, on: ['status'] }], reason }))
    .rejects.toThrow('等待终态可省略 on');
  expect(await repo.listSessionWatches(ctx.session.id)).toEqual([]);
  vi.spyOn(gitlab, 'getPipeline').mockResolvedValue({ id: 15, ref: 'main', sha: 'test', status: 'scheduled' });
  expect(await engine.registerWatches(ctx, { ...pipeline, on: ['scheduled'], reason })).toMatchObject({ alreadySatisfied: true });
});

it('returns a pre-satisfied target immediately through the readonly tool', async () => {
  const { engine, gitlab, repo, ctx } = await setup();
  vi.mocked(gitlab.getIssue).mockResolvedValue({ ...issue, state: 'closed' });
  const [watch, unwatch] = createWatchTools(engine);
  expect([watch, unwatch].map(t => [t.name, t.policy])).toEqual([['detent_watch', 'readonly'], ['detent_unwatch', 'readonly']]);
  expect(await watch.execute({ ...issueTarget(1), reason }, ctx)).toEqual({ alreadySatisfied: true, results: ['42#1 · closed'] });
  expect(await repo.listSessionWatches(ctx.session.id)).toEqual([]);
});

it('resolves pipeline_id and diagnoses a project-local pipeline IID', async () => {
  const { engine, gitlab, ctx, repo } = await setup();
  const p = { id: 201, iid: 4, status: 'running', ref: 'feature' };
  vi.spyOn(gitlab, 'getPipeline').mockImplementation(async (_, id) => {
    if (id !== p.id) throw new GitLabError(404);
    return p;
  });
  vi.spyOn(gitlab, 'listPipelines').mockResolvedValue([p]);
  for (const ref of [undefined, 'feature']) {
    await expect(engine.registerWatches(ctx, { kind: 'pipeline', project, iid: 4, ref, reason })).rejects.toThrow(/pipeline.id.*201/);
  }
  await engine.registerWatches(ctx, { kind: 'pipeline', project, pipeline_id: 201, reason });
  expect(await repo.listSessionWatches(ctx.session.id)).toMatchObject([{ resourceIid: 201 }]);
});

it('commits all-group progress without waking and delivers one aggregate when the last dependency closes', async () => {
  const { engine, ctx, repo, gitlab, wakeQueuedIssue } = await setup();
  const id = ctx.session.id;
  const result = await engine.registerWatches(ctx, { targets: [issueTarget(1), issueTarget(2)], reason, wait_mode: 'all' });
  await engine.handleNormalizedEvent(closeIssue(1));
  expect(await repo.listSessionWatches(id, true)).toMatchObject([{ resourceIid: 2 }]);
  expect(await repo.drainSessionInbox(id)).toEqual([]);
  expect(wakeQueuedIssue).not.toHaveBeenCalled();
  expect(gitlab.createIssueNote).toHaveBeenCalledWith(7, 9, expect.stringContaining('尚余 1'));
  await Promise.all([engine.handleNormalizedEvent(closeIssue(2)), engine.handleNormalizedEvent(closeIssue(2))]);
  expect(wakeQueuedIssue).toHaveBeenCalledExactlyOnceWith(ctx.session);
  const inbox = await repo.drainSessionInbox(id);
  expect(inbox).toMatchObject([{ eventId: 'watch-group:' + result.groupId, sourceKind: 'system' }]);
  for (const part of [reason, 'Closed #1', 'Closed #2']) expect(inbox[0].content).toContain(part);
});

it('retains pre-satisfied all-group members and catches a second target changing during registration', async () => {
  const { engine, ctx, repo, gitlab, wakeQueuedIssue } = await setup();
  vi.mocked(gitlab.getIssue).mockResolvedValueOnce({ ...issue, state: 'closed' }).mockResolvedValueOnce(issue)
    .mockResolvedValue({ ...issue, state: 'closed' });
  expect(await engine.registerWatches(ctx, { targets: [issueTarget(1), issueTarget(2)], reason, wait_mode: 'all' }))
    .toMatchObject({ watching: false, watches: [] });
  expect((await repo.listSessionWatches(ctx.session.id)).map(w => w.status)).toEqual(['RESOLVED', 'RESOLVED']);
  expect(await repo.drainSessionInbox(ctx.session.id)).toMatchObject([{ content: expect.stringMatching(/#1.*closed[\s\S]*#2.*closed/) }]);
  expect(wakeQueuedIssue).toHaveBeenCalledTimes(1);
});

it('cancels any-group siblings and routes the winner to the owning Issue inbox', async () => {
  const { engine, ctx, repo, wakeQueuedIssue } = await setup();
  const session = await repo.getOrCreateSession(7, 10, 'Monitor release');
  await engine.registerWatches({ ...ctx, session }, { targets: [issueTarget(1), issueTarget(2)], reason, wait_mode: 'any' });
  await Promise.all([engine.handleNormalizedEvent(closeIssue(1)), engine.handleNormalizedEvent(closeIssue(2))]);
  expect((await repo.listSessionWatches(session.id)).map(w => w.status).sort()).toEqual(['CANCELED', 'RESOLVED']);
  expect(await repo.drainSessionInbox(session.id)).toHaveLength(1);
  expect(wakeQueuedIssue).toHaveBeenCalledExactlyOnceWith(session);
});

it('syncs bot merges and closes on their originating session and wakes the separate watching Issue', async () => {
  const { engine, ctx, repo, wakeQueuedIssue } = await setup();
  const owner = await repo.getOrCreateSession(project, 12, 'Owns the change');
  const tree = await repo.upsertWorktree({ sessionId: owner.id, targetProjectId: project, targetProjectPath: 'org/repo',
    branchName: 'feature', baseBranch: 'main', directoryName: 'repo', repoHttpUrl: 'https://git.example/repo.git',
    lastCommitSha: null, uncommittedDiff: null, status: 'ACTIVE' });
  const row = { sessionId: owner.id, worktreeId: tree.id, targetProjectId: project, targetProjectPath: 'org/repo',
    mrIid: 1, mrTitle: mr.title, mrWebUrl: mr.web_url, sourceBranch: 'feature', targetBranch: 'main',
    mrState: 'opened' as const, latestPipelineId: null, latestPipelineStatus: null };
  await repo.upsertMergeRequest(row);
  await repo.upsertMergeRequest({ ...row, mrIid: 2 });
  await engine.registerWatches(ctx, { ...mrTarget, reason });
  await engine.handleNormalizedEvent(event('merge_request', { action: 'close', mr: { iid: 2, assignees: [] } }));
  expect(await repo.findMergeRequest(project, 2)).toMatchObject([{ mrState: 'closed' }]);
  expect(wakeQueuedIssue).not.toHaveBeenCalled();
  await engine.handleNormalizedEvent(event('merge_request', { action: 'merge', isBotActor: true, actor: { username: 'bot' },
    mr: { iid: 1, assignees: [], mergeCommitSha: 'abcd' } }));
  expect(await repo.findMergeRequest(project, 1)).toMatchObject([{ mrState: 'merged', mergeCommitSha: 'abcd', mergedBy: 'bot' }]);
  expect(await repo.listActiveWorktrees(owner.id)).toEqual([]);
  expect(wakeQueuedIssue).toHaveBeenCalledExactlyOnceWith(ctx.session);
});

it('keeps a leased worktree active when its last MR merges during a turn', async () => {
  const { repo, engine, session } = await setup();
  const tree = await repo.upsertWorktree({ sessionId: session.id, targetProjectId: project, targetProjectPath: 'org/repo',
    branchName: 'feature', baseBranch: 'main', directoryName: 'repo', repoHttpUrl: mr.web_url,
    lastCommitSha: null, uncommittedDiff: null, status: 'ACTIVE' });
  await repo.upsertMergeRequest({ sessionId: session.id, worktreeId: tree.id, targetProjectId: project,
    targetProjectPath: 'org/repo', mrIid: 1, mrTitle: mr.title, mrWebUrl: mr.web_url,
    sourceBranch: 'feature', targetBranch: 'main', mrState: 'opened', latestPipelineId: null, latestPipelineStatus: null });
  await repo.acquireSessionLease(session.id, 'other-pod', 300);
  await engine.handleNormalizedEvent(event('merge_request', { action: 'merge', mr: { iid: 1, assignees: [], mergeCommitSha: 'abc' } }));
  expect(await repo.findMergeRequest(project, 1)).toMatchObject([{ mrState: 'merged', mergeCommitSha: 'abc' }]);
  expect(await repo.listActiveWorktrees(session.id)).toMatchObject([{ id: tree.id }]);
});

it('waits for aggregate MR approval before waking', async () => {
  const { repo, engine, ctx, gitlab } = await setup();
  const approval = vi.spyOn(gitlab, 'getMergeRequestApprovals').mockResolvedValue({ approvals_left: 1 });
  await engine.registerWatches(ctx, { ...mrTarget, on: ['approved'], reason });
  const signal = event('merge_request', { action: 'approved', mr: { iid: 1, assignees: [] } });
  await engine.handleNormalizedEvent(signal);
  expect(await repo.drainSessionInbox(ctx.session.id)).toEqual([]);
  approval.mockResolvedValue({ approved: true });
  await engine.handleNormalizedEvent({ ...signal, action: 'approval' });
  expect(await repo.drainSessionInbox(ctx.session.id)).toHaveLength(1);
});

it('cancels the remaining all group when a member is withdrawn', async () => {
  const { repo, engine, ctx } = await setup();
  await engine.registerWatches(ctx, { targets: [issueTarget(1), issueTarget(2)], reason, wait_mode: 'all' });
  const [member] = await repo.listSessionWatches(ctx.session.id, true);
  expect(await repo.cancelSessionWatches(ctx.session.id, { watchId: member.id })).toBe(2);
  await engine.handleNormalizedEvent(closeIssue(2));
  expect(await repo.drainSessionInbox(ctx.session.id)).toEqual([]);
});

it('checks human permissions before accepting a note for either an Issue or a generic webhook', async () => {
  const { engine, ctx, repo, gitlab, wakeQueuedIssue } = await setup();
  const canApprove = vi.spyOn(gitlab, 'hasApprovalPermission').mockResolvedValue(false);
  await engine.registerWatches(ctx, { reason, wait_mode: 'all', targets: [
    { ...issueTarget(1), on: ['commented'] }, { kind: 'webhook', project, event_kind: 'note', ref: 'main' },
  ] });
  const note = event('note', { issue: { iid: 1, assignees: [] }, ref: 'main', actor: { id: 5 } });
  await engine.handleNormalizedEvent({ ...note, isBotActor: true });
  await engine.handleNormalizedEvent({ ...note, actor: undefined });
  expect(canApprove).not.toHaveBeenCalled();
  await engine.handleNormalizedEvent(note);
  expect(canApprove).toHaveBeenCalledExactlyOnceWith(project, 5);
  expect(await repo.listSessionWatches(ctx.session.id, true)).toHaveLength(2);
  canApprove.mockResolvedValue(true);
  await engine.handleNormalizedEvent({ ...note, ref: 'dev' });
  expect(wakeQueuedIssue).not.toHaveBeenCalled();
  await engine.handleNormalizedEvent(note);
  expect(wakeQueuedIssue).toHaveBeenCalledTimes(1);
});

it('reports missing hook coverage for the callback URL and allows registration with restricted hook access', async () => {
  const { engine, ctx, gitlab } = await setup('https://detent.example');
  vi.mocked(gitlab.listProjectHooks).mockResolvedValue([hook, { ...hook, url: 'https://other.example', merge_requests_events: true }]);
  expect(await engine.registerWatches(ctx, { ...mrTarget, reason })).toMatchObject({
    watching: true, webhookWarnings: [expect.stringContaining('merge_requests_events')],
  });
  vi.mocked(gitlab.listProjectHooks).mockRejectedValue(new GitLabError(403));
  expect(await engine.registerWatches(ctx, { ...mrTarget, reason })).toMatchObject({ watching: true, webhookWarnings: [] });
});

it('recovers missed MR merges, backs pending checks off and delivers a webhook-only timeout once', async () => {
  vi.useFakeTimers();
  const { engine, ctx, repo, gitlab, config, wakeQueuedIssue } = await setup();
  const report = vi.fn();
  const watchdog = new Watchdog({ config, repo, wakeSession: vi.fn(async () => {}) }, report, engine);
  await repo.upsertMergeRequest({ sessionId: ctx.session.id, worktreeId: null, targetProjectId: project, targetProjectPath: 'org/repo',
    mrIid: 1, mrTitle: mr.title, mrWebUrl: mr.web_url, sourceBranch: 'feature', targetBranch: 'main',
    mrState: 'opened', latestPipelineId: null, latestPipelineStatus: null });
  await engine.registerWatches(ctx, { ...mrTarget, reason });
  await engine.registerWatches(ctx, { ...issueTarget(2), reason });
  await engine.registerWatches(ctx, { kind: 'webhook', event_kind: 'release', project, reason: 'Wait for release', timeout_hours: 2 });
  vi.mocked(gitlab.getMergeRequest).mockResolvedValue({ ...mr, state: 'merged', merge_commit_sha: '1234' });
  for (const [elapsed, backoff] of [[60, 60], [600, 120], [3600, 300]]) {
    vi.advanceTimersByTime(elapsed * 1000);
    await watchdog.scan();
    expect(await repo.listSessionWatches(ctx.session.id, true)).toContainEqual(expect.objectContaining({
      watchKind: 'issue', nextCheckAt: new Date(Date.now() + backoff * 1000),
    }));
  }
  expect(await repo.findMergeRequest(project, 1)).toMatchObject([{ mrState: 'merged', mergeCommitSha: '1234' }]);
  expect(await repo.drainSessionInbox(ctx.session.id)).toMatchObject([{ content: expect.stringContaining('1234') }]);
  vi.advanceTimersByTime(3600_000);
  await watchdog.scan();
  await watchdog.scan();
  expect(await repo.drainSessionInbox(ctx.session.id)).toMatchObject([{ content: expect.stringContaining('Wait for release') }]);
  expect(await repo.listSessionWatches(ctx.session.id)).toContainEqual(expect.objectContaining({ watchKind: 'webhook', status: 'EXPIRED' }));
  expect(wakeQueuedIssue).toHaveBeenCalledTimes(2);
  expect(report).not.toHaveBeenCalled();
});

it('matches pipeline IDs, deployment environments and tag prefixes without counting tag deletion', async () => {
  const { engine, ctx, repo, gitlab, wakeQueuedIssue } = await setup();
  vi.spyOn(gitlab, 'getPipeline').mockResolvedValue({ id: 15, ref: 'main', status: 'running' });
  vi.spyOn(gitlab, 'listDeployments').mockResolvedValue([]);
  vi.spyOn(gitlab, 'listTags').mockResolvedValue([]);
  await engine.registerWatches(ctx, { reason, wait_mode: 'all', targets: [
    { kind: 'pipeline', project, iid: 15 }, { kind: 'deployment', project, ref: 'staging' }, { kind: 'tag', project, ref: 'v1.*' },
  ] });
  const pipeline = event('pipeline', { pipelineId: 15, ref: 'main', status: 'success' });
  const deployment = event('deployment', { deploymentId: 10, environment: 'staging', status: 'success' });
  const tag = event('tag_push', { ref: 'v1.5', sha: 'abc' });
  for (const noise of [{ ...pipeline, pipelineId: 14 }, { ...deployment, environment: 'test' },
    { ...tag, ref: 'v10.0' }, { ...tag, raw: { checkout_sha: null } }]) await engine.handleNormalizedEvent(noise);
  expect(await repo.listSessionWatches(ctx.session.id, true)).toHaveLength(3);
  for (const signal of [pipeline, deployment, tag]) await engine.handleNormalizedEvent(signal);
  expect(await repo.drainSessionInbox(ctx.session.id)).toHaveLength(1);
  expect(wakeQueuedIssue).toHaveBeenCalledTimes(1);
});

it('returns failed job names, deployment status, approved MR state and tag commit from live checks', async () => {
  const { engine, ctx, repo, gitlab } = await setup();
  vi.spyOn(gitlab, 'listPipelines').mockResolvedValue([{ id: 10, ref: 'main', status: 'failed' }]);
  vi.spyOn(gitlab, 'getPipelineJobs').mockResolvedValue([{ id: 11, name: 'compile', status: 'failed' }]);
  vi.spyOn(gitlab, 'getDeployment').mockResolvedValue({ id: 12, status: 'success', environment: { name: 'test' } });
  vi.spyOn(gitlab, 'getMergeRequestApprovals').mockResolvedValue({ approved_by: [{ user: { id: 3, username: 'reviewer' } }] });
  vi.spyOn(gitlab, 'getTag').mockResolvedValue({ name: 'v1.2', message: null, commit: { id: 'ab12cd34' } });
  expect(await engine.registerWatches(ctx, { wait_mode: 'all', reason, targets: [
    { kind: 'pipeline', project, ref: 'main' }, { kind: 'deployment', project, iid: 12 },
    { ...mrTarget, on: ['approved'] }, { kind: 'tag', project, ref: 'v1.2' },
  ] })).toMatchObject({ alreadySatisfied: true, results: [
    expect.stringContaining('compile'), expect.stringContaining('test'), expect.stringContaining('approved'), expect.stringContaining('ab12cd34'),
  ] });
  expect(await repo.listSessionWatches(ctx.session.id)).toEqual([]);
});

it('reuses an outstanding single MR subscription after review without duplicating its wake-up', async () => {
  const { engine, ctx, repo } = await setup();
  const initial = await engine.registerWatches(ctx, { ...mrTarget, reason });
  const again = await engine.registerWatches(ctx, { ...mrTarget, reason: '等待行内修订后的合并', on: ['close', 'merge'], wait_mode: 'all' });
  expect(again.watches?.[0].id).toEqual(initial.watches?.[0].id);
  expect(await repo.listSessionWatches(ctx.session.id, true)).toHaveLength(1);
  await engine.registerWatches(ctx, { ...mrTarget, on: ['merged'], reason });
  expect(await repo.listSessionWatches(ctx.session.id, true)).toHaveLength(2);
});

it('enforces the per-session quota atomically and scopes cancellation to its owner', async () => {
  const { engine, ctx, repo } = await setup();
  const [watch, unwatch] = createWatchTools(engine);
  const target = { kind: 'webhook', project, event_kind: 'release' };
  const request = { reason, targets: Array.from({ length: 12 }, () => target) };
  const attempts = await Promise.allSettled([watch.execute(request, ctx), watch.execute(request, ctx)]);
  expect(attempts.map(a => a.status).sort()).toEqual(['fulfilled', 'rejected']);
  const rows = await repo.listSessionWatches(ctx.session.id, true);
  expect(rows).toHaveLength(12);
  const other = await repo.getOrCreateSession(7, 10, 'Other');
  expect(await unwatch.execute({ group_id: rows[0].groupId }, { ...ctx, session: other })).toEqual({ canceled: 0 });
  expect(await unwatch.execute({ group_id: rows[0].groupId }, ctx)).toEqual({ canceled: 12 });
  await watch.execute(request, ctx);
  expect(await repo.listSessionWatches(ctx.session.id, true)).toHaveLength(12);
});

it('limits simultaneous REST probes to four during a watchdog scan', async () => {
  vi.useFakeTimers();
  const { engine, ctx, repo, gitlab } = await setup();
  await engine.registerWatches(ctx, { reason, wait_mode: 'all', targets: Array.from({ length: 9 }, (_, i) => issueTarget(i + 1)) });
  vi.advanceTimersByTime(60_000);
  let active = 0, peak = 0;
  vi.mocked(gitlab.getIssue).mockImplementation(async () => {
    peak = Math.max(peak, ++active);
    await Promise.resolve();
    active--;
    return { ...issue, state: 'closed' };
  });
  await engine.reconcileDueWatches();
  expect(peak).toBe(4);
  expect(await repo.listSessionWatches(ctx.session.id, true)).toEqual([]);
  expect(await repo.drainSessionInbox(ctx.session.id)).toHaveLength(1);
});

it('requires an authorized human for a generic release webhook', async () => {
  const { engine, ctx, repo, gitlab } = await setup();
  const permission = vi.spyOn(gitlab, 'hasApprovalPermission').mockResolvedValue(false);
  await engine.registerWatches(ctx, { project, kind: 'webhook', event_kind: 'release', on: ['create'], reason });
  const release = event('release', { action: 'create', actor: { id: 2 } });
  await engine.handleNormalizedEvent(release);
  permission.mockResolvedValue(true);
  await engine.handleNormalizedEvent({ ...release, isBotActor: true });
  await engine.handleNormalizedEvent({ ...release, action: 'update' });
  expect(await repo.drainSessionInbox(ctx.session.id)).toEqual([]);
  await engine.handleNormalizedEvent(release);
  expect(await repo.drainSessionInbox(ctx.session.id)).toMatchObject([{ content: expect.stringContaining('create') }]);
});

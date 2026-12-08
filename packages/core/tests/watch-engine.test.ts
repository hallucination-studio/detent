import { randomInt } from 'node:crypto';
import type { Pool } from 'mysql2/promise';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createMySqlPool, initMySqlSchema } from '../src/db/mysql.js';
import { MySqlDetentRepository, type DetentRepository } from '../src/db/repository.js';
import { GitLabClient, GitLabError } from '../src/gitlab/client.js';
import { createWatchTools, WatchEngine } from '../src/orchestrator/watch-engine.js';
import { Watchdog } from '../src/orchestrator/watchdog.js';
import type { IssueSessionRow, NormalizedGitLabEvent } from '../src/types.js';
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

function watchContext(repo: DetentRepository, session: IssueSessionRow, publicUrl?: string) {
  const config = loadConfig({ DETENT_PUBLIC_URL: publicUrl });
  const gitlab = new GitLabClient(config, async () => { throw Error('Unexpected GitLab request'); });
  vi.spyOn(gitlab, 'getProject').mockResolvedValue({ id: project, path_with_namespace: 'org/repo',
    default_branch: 'main', http_url_to_repo: 'https://git.example/org/repo.git' });
  vi.spyOn(gitlab, 'getIssue').mockResolvedValue(issue);
  vi.spyOn(gitlab, 'getMergeRequest').mockResolvedValue(mr);
  vi.spyOn(gitlab, 'listProjectHooks').mockResolvedValue([hook]);
  vi.spyOn(gitlab, 'createIssueNote').mockResolvedValue({ id: 123 });
  const ctx = { session, repo, permissionMode: session.permissionMode, workspaceRoot: '/tmp' };
  const wakeQueuedIssue = vi.fn(async () => {});
  const engine = new WatchEngine({ gitlab, repo, config, wakeQueuedIssue });
  return { engine, gitlab, config, repo, session, ctx, wakeQueuedIssue };
}

async function setup(publicUrl?: string) {
  const repo = new InMemoryDetentRepository();
  const session = await repo.getOrCreateSession(7, 9, 'Monitor external release');
  return { ...watchContext(repo, session, publicUrl), repo };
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
  expect(await engine.registerWatches(ctx, request)).toEqual({ alreadySatisfied: true, supersededCount: 0, activeWatchCount: 0, results: ['42!1 · closed'] });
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
  expect(await watch.execute({ ...issueTarget(1), reason }, ctx)).toEqual({ alreadySatisfied: true, supersededCount: 0, activeWatchCount: 0, results: ['42#1 · closed'] });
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
    .toMatchObject({ watching: false, watches: [], supersededCount: 0, activeWatchCount: 0 });
  expect((await repo.listSessionWatches(ctx.session.id)).map(w => w.status)).toEqual(['RESOLVED', 'RESOLVED']);
  expect(await repo.drainSessionInbox(ctx.session.id)).toMatchObject([{ content: expect.stringMatching(/#1.*closed[\s\S]*#2.*closed/) }]);
  expect(wakeQueuedIssue).toHaveBeenCalledTimes(1);
});

it('reports the surviving watch when another registration supersedes it during the live check', async () => {
  const { engine, ctx, repo, gitlab } = await setup();
  vi.mocked(gitlab.getIssue).mockResolvedValueOnce(issue).mockImplementationOnce(async () => {
    await engine.registerWatches(ctx, { ...issueTarget(1), on: ['closed', 'commented'], reason });
    return issue;
  });
  const receipt = await engine.registerWatches(ctx, { ...issueTarget(1), reason });
  expect(receipt).toMatchObject({ watching: false, watches: [], activeWatchCount: 1, supersededCount: 0 });
  expect(await repo.drainSessionInbox(ctx.session.id)).toEqual([]);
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

for (const backend of ['memory', 'MySQL']) {
  describe.skipIf(backend === 'MySQL' && process.env.DETENT_TEST_MYSQL !== '1')(backend + ' watch registration', () => {
    let pool: Pool | undefined;
    let repo: DetentRepository;
    const hub = randomInt(1, 2 ** 30);
    let iid = 0;
    let session: IssueSessionRow;

    beforeAll(async () => {
      if (backend === 'MySQL') {
        pool = createMySqlPool(loadConfig(process.env));
        await initMySqlSchema(pool);
        repo = new MySqlDetentRepository(pool);
      } else repo = new InMemoryDetentRepository();
    }, 120000);
    afterEach(async () => { await repo.expireSessionWatches(session.id); });
    afterAll(async () => { await pool?.end(); });

    async function fixture() {
      session = await repo.getOrCreateSession(hub, ++iid, 'Watch registration');
      return watchContext(repo, session);
    }

    it.each(['single', 'all'])('replaces the old %s wait and wakes only after the new pipeline and MR finish', async oldMode => {
      const { engine, ctx, gitlab, wakeQueuedIssue } = await fixture();
      const pipeline = (id: number) => ({ kind: 'pipeline' as const, project, pipeline_id: id });
      vi.spyOn(gitlab, 'getPipeline').mockImplementation(async (_, id) => ({ id, ref: 'main', status: 'running' }));
      const old = await engine.registerWatches(ctx, oldMode === 'single' ? { ...mrTarget, reason } :
        { targets: [pipeline(1), mrTarget], wait_mode: 'all', reason });
      const next = await engine.registerWatches(ctx, { targets: [pipeline(2), mrTarget], wait_mode: 'all', reason });
      expect(next).toMatchObject({ watching: true, supersededCount: oldMode === 'single' ? 1 : 2, activeWatchCount: 2 });
      const history = await repo.listSessionWatches(ctx.session.id);
      for (const row of old.watches!) {
        expect(history).toContainEqual(expect.objectContaining({ id: row.id, status: 'CANCELED', resolvedAt: expect.any(Date) }));
        expect(await repo.resolveSessionWatches([{ watchId: row.id, eventKey: 'stale', resultSummary: 'old event' }])).toEqual([]);
      }
      await engine.handleNormalizedEvent(event('pipeline', { pipelineId: 1, status: 'success' }));
      await engine.handleNormalizedEvent(event('merge_request', { action: 'merge', mr: { iid: 1, assignees: [] } }));
      expect(await repo.listSessionWatches(ctx.session.id, true)).toMatchObject([{ groupId: next.groupId, resourceIid: 2 }]);
      expect(wakeQueuedIssue).not.toHaveBeenCalled();
      await repo.acquireSessionLease(ctx.session.id, 'reader', 60);
      expect(await repo.drainSessionInbox(ctx.session.id, 'reader')).toEqual([]);
      await engine.handleNormalizedEvent(event('pipeline', { pipelineId: 2, status: 'success' }));
      expect(await repo.drainSessionInbox(ctx.session.id, 'reader')).toMatchObject([{ eventId: 'watch-group:' + next.groupId }]);
      expect(wakeQueuedIssue).toHaveBeenCalledTimes(1);
      await repo.releaseSessionLease(ctx.session.id, 'reader');
    });

    it('reuses an equivalent single with its original dates and replaces intersecting states only', async () => {
      const { engine, ctx } = await fixture();
      const initial = await engine.registerWatches(ctx, { ...mrTarget, reason });
      const again = await engine.registerWatches(ctx, { ...mrTarget, reason: 'Revised', on: ['close', 'merge', 'merge'],
        wait_mode: 'all', timeout_hours: 1 });
      expect(again).toMatchObject({ watches: initial.watches, supersededCount: 0, activeWatchCount: 1 });
      const narrowed = await engine.registerWatches(ctx, { ...mrTarget, on: ['merged'], reason });
      expect(narrowed).toMatchObject({ supersededCount: 1, activeWatchCount: 1 });
      expect(await repo.listSessionWatches(ctx.session.id)).toContainEqual(expect.objectContaining({
        id: initial.watches![0].id, status: 'CANCELED', resolvedAt: expect.any(Date),
      }));
      await engine.registerWatches(ctx, { ...mrTarget, reason });
      expect(await engine.registerWatches(ctx, { ...mrTarget, on: ['commented'], reason }))
        .toMatchObject({ supersededCount: 0, activeWatchCount: 2 });
      const pending = await repo.listSessionWatches(ctx.session.id, true);
      expect(pending.map(w => w.targetStates)).toEqual(expect.arrayContaining([['commented'], ['merged', 'closed']]));
    });

    it.each([true, false])('supersedes only the matching any member with wildcard on the old side = %s', async oldWildcard => {
      const { engine, ctx } = await fixture();
      const target = { kind: 'webhook' as const, project, event_kind: 'release' };
      const old = await engine.registerWatches(ctx, { targets: [{ ...target, on: [oldWildcard ? '*' : 'create'] }, mrTarget], reason });
      const next = await engine.registerWatches(ctx, { ...target, on: [oldWildcard ? 'create' : '*'], reason });
      expect(next).toMatchObject({ supersededCount: 1, activeWatchCount: 2 });
      expect(await repo.listSessionWatches(ctx.session.id, true)).toContainEqual(expect.objectContaining({
        watchKind: 'merge_request', groupId: old.groupId, status: 'PENDING',
      }));
    });

    it('keeps settled group history and confines supersession to the registering session', async () => {
      const { engine, ctx } = await fixture();
      const other = await repo.getOrCreateSession(hub, ++iid, 'Separate session');
      const old = await engine.registerWatches(ctx, { targets: [issueTarget(1), mrTarget], reason, wait_mode: 'all' });
      const independent = await engine.registerWatches({ session: other }, { ...mrTarget, reason });
      await engine.handleNormalizedEvent(closeIssue(1));
      const next = await engine.registerWatches(ctx, { ...mrTarget, reason });
      expect(next).toMatchObject({ supersededCount: 1, activeWatchCount: 1 });
      const history = (await repo.listSessionWatches(ctx.session.id)).filter(w => w.groupId === old.groupId);
      expect(history.map(w => w.status).sort()).toEqual(['CANCELED', 'RESOLVED']);
      expect(await repo.listSessionWatches(other.id, true)).toMatchObject([{ id: independent.watches![0].id }]);
      await repo.expireSessionWatches(other.id);
    });

    it('checks quota after replacement and leaves the old watch intact on overflow', async () => {
      const { engine, ctx } = await fixture();
      const targets = Array.from({ length: 20 }, (_, i) => issueTarget(i + 1));
      await engine.registerWatches(ctx, { targets, reason });
      const before = await repo.listSessionWatches(ctx.session.id);
      await expect(engine.registerWatches(ctx, { targets: [issueTarget(1), issueTarget(21)], reason })).rejects.toThrow('20');
      expect(await repo.listSessionWatches(ctx.session.id)).toEqual(before);
      expect(await engine.registerWatches(ctx, { ...issueTarget(1), reason })).toMatchObject({ supersededCount: 1, activeWatchCount: 20 });
      expect(await repo.listSessionWatches(ctx.session.id, true)).toHaveLength(20);
    });

    it('settles disjoint groups independently', async () => {
      const { engine, ctx, wakeQueuedIssue } = await fixture();
      const first = await engine.registerWatches(ctx, { targets: [issueTarget(1), issueTarget(2)], wait_mode: 'all', reason });
      const second = await engine.registerWatches(ctx, { targets: [issueTarget(3), issueTarget(4)], wait_mode: 'all', reason });
      expect(second).toMatchObject({ supersededCount: 0, activeWatchCount: 4 });
      await repo.acquireSessionLease(ctx.session.id, 'reader', 60);
      for (const iid of [1, 3, 2]) await engine.handleNormalizedEvent(closeIssue(iid));
      expect(await repo.drainSessionInbox(ctx.session.id, 'reader')).toMatchObject([{ eventId: 'watch-group:' + first.groupId }]);
      expect(await repo.listSessionWatches(ctx.session.id, true)).toMatchObject([{ groupId: second.groupId, resourceIid: 4 }]);
      await repo.consumeClaimedInbox(ctx.session.id, 'reader');
      await engine.handleNormalizedEvent(closeIssue(4));
      expect(await repo.drainSessionInbox(ctx.session.id, 'reader')).toMatchObject([{ eventId: 'watch-group:' + second.groupId }]);
      expect(wakeQueuedIssue).toHaveBeenCalledTimes(2);
      await repo.releaseSessionLease(ctx.session.id, 'reader');
    });
  });
}

it('enforces the per-session quota atomically and scopes cancellation to its owner', async () => {
  const { engine, ctx, repo } = await setup();
  const [watch, unwatch] = createWatchTools(engine);
  const target = { kind: 'webhook', project, event_kind: 'release' };
  const request = { reason, targets: Array.from({ length: 12 }, () => target) };
  const disjoint = { ...request, targets: request.targets.map(t => ({ ...t, event_kind: 'deployment' })) };
  const attempts = await Promise.allSettled([watch.execute(request, ctx), watch.execute(disjoint, ctx)]);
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

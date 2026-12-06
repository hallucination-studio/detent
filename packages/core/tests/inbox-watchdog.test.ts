import { pipelineTarget } from './watch-fixture.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createDetentApp } from '../src/app.js';
import * as mysql from '../src/db/mysql.js';
import { MySqlDetentRepository } from '../src/db/repository.js';
import { GitLabClient } from '../src/gitlab/client.js';
import { loadConfig } from '../src/config.js';
import { SessionOrchestrator } from '../src/orchestrator/session-orchestrator.js';
import { Watchdog } from '../src/orchestrator/watchdog.js';
import { InMemoryDetentRepository } from './memory-repository.js';
import { setup } from './inbox-fixture.js';

it('recovers an expired turn once across pods, reports exhaustion and wakes stranded inboxes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-watchdog-'));
  try {
    const { repo, gitlab, run, pod, other } = await setup(root);
    const [recover, exhaust, inbox, waiting] = await Promise.all([1, 2, 3, 4].map(i => repo.getOrCreateSession(1, i, 'session')));
    for (const s of [recover, exhaust]) await repo.acquireSessionLease(s.id, 'old', -1);
    await repo.updateSessionState(exhaust.id, { recoveryAttempts: 1 });
    await repo.createSessionWatches([pipelineTarget(exhaust.id, 5, 42, 'main')]);
    await repo.updateSessionState(inbox.id, { status: 'IDLE', permissionMode: 'default' });
    await repo.updateSessionState(waiting.id, { status: 'WAITING_TOOL' });
    for (const s of [inbox, waiting, exhaust]) await repo.enqueueSessionInbox({ sessionId: s.id, eventId: 'e', sourceKind: 'note', content: 'follow up' });
    const report = vi.fn();
    const counts: number[] = [];
    run.mockImplementation(async t => {
      counts.push((await repo.getSession(t.session.id))!.recoveryAttempts);
      return 'ok';
    });
    await Promise.all([new Watchdog(pod, report).scan(), new Watchdog(other, report).scan()]);
    expect(report).not.toHaveBeenCalled();
    expect(run.mock.calls.map(([t]) => t.session.id).sort()).toEqual([recover.id, inbox.id].sort());
    expect(counts.sort()).toEqual([0, 1]);
    expect(run.mock.calls.find(([t]) => t.session.id === inbox.id)?.[0].prompt).toContain('follow up');
    expect(await repo.getSession(recover.id)).toMatchObject({ status: 'IDLE', recoveryAttempts: 0, lockedByPod: null });
    expect(await repo.getSession(exhaust.id)).toMatchObject({ status: 'FAILED', recoveryAttempts: 1 });
    expect(gitlab.createIssueNote.mock.calls).toContainEqual([1, 2, expect.stringContaining('恢复')]);
    expect(await repo.drainSessionInbox(exhaust.id)).toHaveLength(0);
    expect(await repo.listSessionWatches(exhaust.id)).toMatchObject([{ status: 'EXPIRED' }]);
    expect(await repo.drainSessionInbox(waiting.id)).toHaveLength(1);
    const card = await repo.createApprovalRequest(waiting.id, 'ASK_USER', 'AskUserQuestion', {});
    await repo.enqueueSessionInbox({ sessionId: waiting.id, eventId: 'system', sourceKind: 'system', content: 'pipeline complete' });
    expect((await repo.listSessionsWithPendingInbox()).map(s => s.id)).toEqual([waiting.id]);
    await repo.updateApprovalNoteId(card.id, 7);
    expect(await repo.listSessionsWithPendingInbox()).toEqual([]);
    gitlab.hasApprovalPermission.mockResolvedValue(true);
    await other.handleUserIntent(1, 4, { type: 'PROMPT', userId: 8, username: 'reviewer', comment: '选第二项' }, 'answer');
    expect(await repo.getApproval(card.id)).toMatchObject({ status: 'APPROVED', decidedBy: 'reviewer', decisionComment: '选第二项' });
    expect(await repo.getSession(waiting.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });

  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reports a turn deadline, releases the lease and permits a subsequent unlimited turn', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-deadline-'));
  try {
    const { config, repo, run, pod, gitlab } = await setup(root);
    const session = await repo.getOrCreateSession(1, 12, 'deadline');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    run.mockImplementation(async ({ controller }) => {
      vi.advanceTimersByTime(config.agentTurnTimeoutMs || 600000);
      controller.signal.throwIfAborted();
      return 'finished';
    });
    await pod.resumeSession(session.id, 'inspect');
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'FAILED', lockedByPod: null });
    expect(gitlab.updateIssueNote.mock.lastCall).toContainEqual(expect.stringContaining('本轮执行超时'));
    config.agentTurnTimeoutMs = 0;
    await pod.resumeSession(session.id, 'continue');
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
  } finally {
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  }
});

it('enforces the watchdog floor, disabled mode, defaults and recovery limits', () => {
  expect(loadConfig({})).toMatchObject({ watchdogIntervalMs: 30000, watchdogMaxRecoveries: 1, mrMaxAutoFixAttempts: 3 });
  for (const blank of ['', '  ']) {
    expect(loadConfig({ WATCHDOG_INTERVAL_MS: blank, WATCHDOG_MAX_RECOVERIES: blank, MR_MAX_AUTO_FIX_ATTEMPTS: blank }))
      .toMatchObject({ watchdogIntervalMs: 30000, watchdogMaxRecoveries: 1, mrMaxAutoFixAttempts: 3 });
  }
  for (const interval of ['0', '15000']) expect(loadConfig({ WATCHDOG_INTERVAL_MS: interval }).watchdogIntervalMs).toBe(Number(interval));
  for (const interval of ['-1', '14', '14999']) expect(() => loadConfig({ WATCHDOG_INTERVAL_MS: interval })).toThrow();
  expect(() => loadConfig({ WATCHDOG_MAX_RECOVERIES: '6' })).toThrow();
  expect(() => loadConfig({ MR_MAX_AUTO_FIX_ATTEMPTS: '11' })).toThrow();
});

it('revises a plan when a comment arrives during publication of its approval card', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-late-plan-'));
  try {
    const { repo, gitlab, run, pod, other } = await setup(root);
    const session = await repo.getOrCreateSession(1, 5, 'plan');
    run.mockImplementation(async ({ gate, prompt }) => {
      await gate.canUseTool('ExitPlanMode', { plan: prompt });
      return 'Waiting for review';
    });
    let firstCard: string | undefined;
    gitlab.updateIssueNote.mockImplementationOnce(async () => {
      firstCard = (await repo.getLatestPendingApproval(session.id))!.id;
      await other.handleUserIntent(1, 5, { type: 'PROMPT', comment: 'add tests', username: 'dev', userId: 7 }, 'late');
    });
    await pod.resumeSession(session.id, 'initial', { permissionMode: 'plan' });
    expect(run.mock.calls.map(([t]) => t.prompt)).toEqual(['initial', '@dev: add tests']);
    expect((await repo.getApproval(firstCard!))?.status).toBe('EXPIRED');
    expect((await repo.getLatestPendingApproval(session.id))?.id).not.toBe(firstCard);
    expect(await repo.getSession(session.id)).toMatchObject({ status: 'WAITING_PLAN', lockedByPod: null });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('finishes the last SDK plan trace before another pod can vote on the same note', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-plan-trace-'));
  try {
    const { repo, gitlab, run, pod, config } = await setup(root);
    config.noteStreamThrottleMs = 60000;
    const session = await repo.getOrCreateSession(1, 5, 'plan');
    const writes: { body: string; leased: boolean }[] = [];
    gitlab.updateIssueNote.mockImplementation(async (_project, _iid, _note, body) => {
      writes.push({ body, leased: Boolean((await repo.getSession(session.id))?.lockedByPod) });
    });
    run.mockImplementation(async ({ gate, progress }) => {
      try {
        await gate.canUseTool('ExitPlanMode', { plan: 'Update the service' });
        return '';
      } finally {
        progress({ id: 'final-step', name: 'ExitPlanMode', input: '', result: 'plan ready for review' });
      }
    });
    await pod.resumeSession(session.id, 'plan', { permissionMode: 'plan' });
    expect((await repo.getSession(session.id))?.lockedByPod).toBeNull();
    expect(writes.at(-1)).toEqual({ body: expect.stringContaining('plan ready for review'), leased: true });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('starts and stops one low-frequency timer, including when disabled', async () => {
  const repo = new InMemoryDetentRepository();
  const scan = vi.spyOn(repo, 'listExpiredActiveSessions');
  const config = loadConfig({ WATCHDOG_INTERVAL_MS: '0' });
  const watchdog = new Watchdog({ config, repo, wakeSession: vi.fn() }, vi.fn());
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
  vi.useFakeTimers();
  try {
    watchdog.start();
    await vi.advanceTimersByTimeAsync(30000);
    expect(scan).not.toHaveBeenCalled();
    config.watchdogIntervalMs = 15000;
    watchdog.start();
    watchdog.start();
    await vi.advanceTimersByTimeAsync(15749);
    expect(scan).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(scan).toHaveBeenCalledOnce();
    await watchdog.stop();
    await vi.advanceTimersByTimeAsync(30000);
    expect(scan).toHaveBeenCalledOnce();
  } finally {
    await watchdog.stop();
    vi.useRealTimers();
    random.mockRestore();
  }
});

it('dispatches an HTTP note into the inbox before the opening webhook releases its queue', async () => {
  const config = loadConfig({ GITLAB_WEBHOOK_SECRET: 'test', WATCHDOG_INTERVAL_MS: '0' });
  const repo = new InMemoryDetentRepository();
  const schema = vi.spyOn(mysql, 'initMySqlSchema').mockResolvedValue();
  const identity = vi.spyOn(GitLabClient.prototype, 'initBotIdentity').mockResolvedValue();
  const watches = vi.spyOn(MySqlDetentRepository.prototype, 'listProjectPendingWatches').mockResolvedValue([]);
  const policy = vi.spyOn(GitLabClient.prototype, 'getRepositoryFile').mockResolvedValue(null);
  const journal = (['receiveWebhook','listDueWebhookKeys','claimWebhooks','renewWebhooks','finishWebhooks'] as const)
    .map(name => vi.spyOn(MySqlDetentRepository.prototype, name).mockImplementation(repo[name].bind(repo)));
  const lookup = vi.spyOn(MySqlDetentRepository.prototype, 'getSessionByIssue').mockImplementation(repo.getSessionByIssue.bind(repo));
  const inbox = vi.spyOn(MySqlDetentRepository.prototype, 'routeUserNote').mockImplementation(repo.routeUserNote.bind(repo));
  const lease = vi.spyOn(MySqlDetentRepository.prototype, 'acquireSessionLease').mockImplementation(repo.acquireSessionLease.bind(repo));
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const opened = vi.spyOn(SessionOrchestrator.prototype, 'handleIssueOpened').mockImplementation(async () => {
    const s = await repo.getOrCreateSession(1, 8, 'test');
    await repo.acquireSessionLease(s.id, 'opening-turn', 30);
    await hold;
    await repo.releaseSessionLease(s.id, 'opening-turn');
  });
  const app = createDetentApp(config, { runner: { run: vi.fn() } });
  const post = (payload: object) => app.inject({ method: 'POST', url: '/webhooks/gitlab',
    headers: { 'x-gitlab-token': 'test' }, payload: { user: { id: 1, username: 'dev' }, project: { id: 1 }, ...payload } });
  try {
    expect((await post({ object_kind: 'issue', object_attributes: { iid: 8, title: 'test', action: 'open' } })).statusCode).toBe(202);
    await vi.waitFor(() => expect(opened).toHaveBeenCalledOnce());
    expect((await post({ object_kind: 'note', issue: { iid: 8 }, object_attributes: { id: 4, noteable_type: 'Issue', note: 'new input' } })).statusCode).toBe(202);
    await vi.waitFor(() => expect(inbox).toHaveBeenCalledOnce());
    const s = (await repo.getSessionByIssue(1, 8))!;
    expect(s.lockedByPod).toBe('opening-turn');
    expect(await repo.drainSessionInbox(s.id)).toMatchObject([{ content: 'new input', senderUsername: 'dev' }]);
  } finally {
    release();
    await app.close();
    for (const mock of [...journal, schema, identity, lookup, inbox, lease, opened, policy, watches]) mock.mockRestore();
  }
});

it('commits a reopening comment while the closing pod still owns the lease', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-reopen-lease-'));
  try {
    const { repo, pod, other, run, gitlab } = await setup(root);
    gitlab.hasApprovalPermission.mockResolvedValue(true);
    gitlab.getIssue.mockResolvedValue({ state: 'opened', labels: [] });
    const s = await repo.getOrCreateSession(1, 42, 'original request');
    await repo.acquireSessionLease(s.id, 'closing-pod', 30);
    await repo.updateSessionState(s.id, { status: 'DONE', agentSessionId: 'original', permissionMode: 'plan', recoveryAttempts: 2 });
    const delivery = pod.handleUserIntent(1, 42, { type: 'PROMPT', comment: 'adjust the fix', userId: 7, username: 'dev' }, 'reopening-note');
    try {
      await vi.waitFor(async () => expect(await repo.getSession(s.id)).toMatchObject({
        status: 'IDLE', lockedByPod: 'closing-pod', permissionMode: 'default', recoveryAttempts: 0,
      }));
      await other.handleIssueOpened({ object_kind: 'issue', project: { id: 1 }, user: { id: 7, username: 'dev' },
        object_attributes: { action: 'reopen', iid: 42, title: 'original request' } });
      expect(gitlab.createIssueNote).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await repo.releaseSessionLease(s.id, 'closing-pod');
      await delivery;
    }
    expect(run.mock.calls.map(([turn]) => turn.prompt)).toEqual(['@dev: adjust the fix']);
    expect(await repo.getSession(s.id)).toMatchObject({ status: 'IDLE', lockedByPod: null });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('deduplicates system callbacks and preserves the stored mode for system-only batches', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'detent-callback-'));
  try {
    const { repo, pod, other, run } = await setup(root);
    const s = await repo.getOrCreateSession(1, 5, 'callback');
    expect(await pod.deliverSystemEvent('missing', 'job/1', 'ignored')).toBe(false);
    const turns: [string, string][] = [];
    run.mockImplementation(async t => {
      turns.push([t.prompt, t.session.permissionMode]);
      if (turns.length === 1) {
        expect(await other.deliverSystemEvent(s.id, 'job/2', 'private-key', { sender: 'worker' })).toBe(true);
      }
      return 'done';
    });
    await repo.updateSessionState(s.id, { status: 'IDLE', permissionMode: 'default' });
    expect(await pod.deliverSystemEvent(s.id, 'job/1', 'completed private-key')).toBe(true);
    const acquire = vi.spyOn(repo, 'acquireSessionLease');
    expect(await other.deliverSystemEvent(s.id, 'job/1', 'duplicate')).toBe(false);
    expect(acquire).not.toHaveBeenCalled();
    expect(turns).toEqual([['@detent: completed ***', 'default'], ['@worker: ***', 'default']]);

    await repo.updateSessionState(s.id, { status: 'WAITING_TOOL', permissionMode: 'default' });
    expect(await pod.deliverSystemEvent(s.id, 'job/3', 'queued')).toBe(true);
    expect(run).toHaveBeenCalledTimes(2);
    await repo.enqueueSessionInbox({ sessionId: s.id, eventId: 'human', sourceKind: 'note', senderUsername: 'dev', content: 'new request' });
    await repo.updateSessionState(s.id, { status: 'IDLE' });
    await pod.wakeSession(s, 'inbox');
    expect(turns.at(-1)).toEqual(['@detent: queued\n\n@dev: new request', 'default']);
    await repo.updateSessionState(s.id, { status: 'DONE' });
    expect(await pod.deliverSystemEvent(s.id, 'job/4', 'ignored')).toBe(false);
    expect(await repo.drainSessionInbox(s.id)).toEqual([]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

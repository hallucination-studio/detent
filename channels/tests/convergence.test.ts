import { execFileSync } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { loadAdapterModuleMeta } from '../../executor/adapters/runner.ts';
import { admitCliRequest, connectionEnvelope, resolveConnection } from '../../executor/exchange/envelope.ts';
import { AdapterObserver } from '../../executor/exchange/observer.ts';
import { EphemeralSecretStore } from '../../executor/exchange/secrets.ts';
import { loadHubRepository, synthesizeHubRegistrations } from '../../executor/hub.ts';
import * as workspaceMod from '../../executor/lab/workspace.ts';
import type { DeliveryStore } from '../../executor/relay/delivery-store.ts';
import type { ExecutorService } from '../../executor/service.ts';
import type { ReconcileQueue, ScheduleFireStore, SessionWriterLeaseStore } from '../../executor/relay/control-plane.ts';
import { RelayStore, type CaseWatch, type ClaimedWakeup } from '../../executor/relay/store.ts';
import { GitLabClient } from '../../gitlab/src/index.ts';
import { reconcile } from '../executor.ts';
import { backfillVisibleHistory, webhook } from '../gitlab/index.ts';
import { reportPromotionOutcome } from '../gitlab/automation.ts';
import { relayEvents } from '../gitlab/relay.ts';
import { findDueSlots, startScheduler } from '../scheduler.ts';
import { loadWebhookSources, ingestGenericWebhook, webhookRepoAccess } from '../webhooks/generic.ts';
import { WebhookImAdapter } from '../im/webhook.ts';
import { Colleague, type Partition } from '../colleague.ts';
import { createGitSignatureRevisionVerifier, signedInteractionApprovalVerifier, signInteractionPayload } from '../approvals.ts';
import { createArtifactHistorySync, createRepoRemoteResolver } from '../config.ts';
import { createChannelEngine, settleUnattendedChanges, tryDelegatedAutoApprove, UnattendedWakeLimiter } from '../engine.ts';
import { ArtifactStore } from '../../executor/artifact-store.ts';
import type { SealBackend } from '../../executor/seal.ts';
import { deliveries } from '../gitlab/delivery.ts';
import { formatTimestampInZone, mergeBotLabel } from '../labels.ts';

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('scopes registered default and custom webhook speakers to the matching project or repository', () => {
  const auth = { kind: 'bearer', tokenEnv: 'HOOK_KEY' };
  const sources = loadWebhookSources({ HOOK_KEY: 'test', DETENT_WEBHOOK_SOURCES: JSON.stringify([
    { source: 'alerts', auth, projectId: 'svc' },
    { source: 'build', auth, projectId: 42, speakerId: '7' },
    { source: 'unscoped', auth },
  ]) });
  const repo = { project: 'svc', projectId: '42' };
  expect(webhookRepoAccess(sources, repo, 'system:webhook:alerts')).toBe(true);
  expect(webhookRepoAccess(sources, repo, '7')).toBe(true);
  for (const speaker of ['7', 'system:webhook:alerts', 'system:webhook:missing', 'system:webhook:unscoped']) {
    expect(webhookRepoAccess(sources, { project: 'another', projectId: 43 }, speaker)).toBe(false);
  }
  expect(webhookRepoAccess(sources, repo, 'system:webhook:build')).toBe(false);
  expect(webhookRepoAccess(sources, repo, '8')).toBeUndefined();
});

it.each(['confirmed', 'unknown'])('settles each unique delegated change once (%s) and previews the remainder', async execution => {
  const room: Partition = { channel: 'schedule', permissionDomain: 'ops', projectId: 'svc', topic: 'schedule/check',
    threadScope: 'default', speakerId: 'system:scheduler', audience: 'internal', internal: false };
  const executor = {
    change: async (id: string) => ({ id, owner: room, operation: 'run', delegateReady: id === 'auto',
      effectId: 'effect', expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    available: async () => [{ policy: { operation: 'run', delegatedAutoApprove: true } }],
    voted: async () => false,
    authorizeByPolicy: vi.fn(async () => 'grant'),
    commit: vi.fn(async () => ({ execution })),
  } as unknown as ExecutorService;
  const beforeCommit = vi.fn(async () => {});
  const onPending = vi.fn(async (id: string) => id === 'hidden' ? 'restricted' as const : 'waiting_approval' as const);
  const enqueue = vi.fn();
  const result = await settleUnattendedChanges({ executor, room, changes: ['auto', 'manual', 'auto', 'hidden', 'manual'],
    beforeCommit, onPending, reconcileQueue: { enqueue } as unknown as ReconcileQueue });
  expect(beforeCommit).toHaveBeenCalledOnce();
  expect(executor.authorizeByPolicy).toHaveBeenCalledExactlyOnceWith('auto', 'run');
  expect(executor.commit).toHaveBeenCalledExactlyOnceWith('auto', 'grant');
  expect(onPending.mock.calls).toEqual([['manual'], ['hidden']]);
  expect(result).toEqual({ notes: [expect.any(String)], pendingIds: ['manual', 'hidden'],
    allConfirmed: execution === 'confirmed', hasRestricted: true });
  expect(enqueue).toHaveBeenCalledTimes(execution === 'confirmed' ? 0 : 1);
});

function watchFixture(now: Date, watches: CaseWatch[]) {
  const row = { case_id: 'c1', permission_domain: 'ops', origin_channel: 'gitlab', origin_project_id: '1',
    origin_topic: 'issue/2', thread_scope: 'timeline', speaker_id: '7', audience: 'internal', internal_flag: 0,
    session_id: 's1', status: 'WATCHING', business_key: null, budget_json: '{}', watches_json: JSON.stringify(watches),
    due_at: new Date(9000), created_at: now, updated_at: now };
  const payloads: Record<string, unknown>[] = [];
  const saved = new Map<string, CaseWatch>();
  const updates: Record<string, unknown> = {};
  const tx = {
    async query(sql: string) {
      if (sql.includes('SELECT UTC_TIMESTAMP')) return [{ ts: now }];
      if (sql.includes('FROM inbox_wakeups')) return [{ ...row, wakeup_id: 'wake', dedup_key: 'key', kind: 'OVERDUE_POLL',
        state: 'READY', lease_owner: null, lease_until: null, generation: 0, dsh_message_id: 'msg',
        payload_json: JSON.stringify(payloads.at(-1)) }];
      if (sql.includes('FROM cases')) return [row];
      return watches.map(w => ({ case_id: row.case_id, watch_id: w.watchId, watch_json: JSON.stringify(w),
        timeout_at: new Date(w.timeoutAt) }));
    },
    async execute(sql: string, params: unknown[]) {
      if (sql.includes('INSERT INTO inbox_wakeups')) payloads.push(JSON.parse(String(params[7])));
      if (sql.includes('UPDATE watches SET next_poll_at')) updates.nextPollAt = params[0];
      if (sql.includes('UPDATE cases SET due_at')) updates.dueAt = params[0];
      if (sql.includes('INSERT INTO watches')) saved.set(String(params[0]), JSON.parse(String(params[11])));
      if (sql.includes('UPDATE cases SET watches_json')) row.watches_json = String(params[0]);
    },
  };
  const clientStub = { ...tx, transaction: (work: (t: typeof tx) => unknown) => work(tx) };
  const store = new RelayStore(clientStub as unknown as ConstructorParameters<typeof RelayStore>[0]);
  return { store, payloads, saved, updates };
}

it('advances due watches silently before their timeout', async () => {
  const now = new Date(10000);
  const { store, payloads, updates } = watchFixture(now, [{
    watchId: 'pending', kind: 'adapter', targetId: 'deploy', createdAt: new Date(0).toISOString(),
    timeoutAt: new Date(100000).toISOString(),
  }]);
  expect(await store.enqueueOverdueWatchWakeups(now.toISOString())).toBe(0);
  expect(payloads).toEqual([]);
  expect(updates).toEqual({ nextPollAt: '1970-01-01 00:01:10.000', dueAt: '1970-01-01 00:01:10.000' });
});

it('wakes once for only the expired subset, including the exact deadline', async () => {
  const now = new Date(10000);
  const { store, payloads } = watchFixture(now, ['build', 'test', 'deploy'].map((targetId, i) => ({
    watchId: targetId, kind: 'adapter', adapterId: 'ci', targetId, createdAt: new Date(0).toISOString(),
    timeoutAt: new Date(now.getTime() + i - 1).toISOString(),
  })));
  expect(await store.enqueueOverdueWatchWakeups(now.toISOString())).toBe(1);
  expect(payloads).toHaveLength(1);
  expect(payloads[0]).toMatchObject({ timedOut: true, watches: [
    { watchId: 'build', timedOut: true }, { watchId: 'test', timedOut: true },
  ], summary: '到期复查：ci / build、ci / test。有等待项已超时，结果仍未知。' });
});

it('upserts the original open watch when a repeated registration generates a new ID', async () => {
  const now = new Date(10000);
  const { store, saved } = watchFixture(now, []);
  const first: CaseWatch = { kind: 'adapter', watchId: 'original', adapterId: 'ci', binding: 'build', resourceKey: 'repo',
    projectId: 7, targetId: 'branch', targetSha: 'a'.repeat(40), createdAt: now.toISOString(),
    timeoutAt: new Date(100000).toISOString(), input: { ref: 'old' }, expected: { status: 'pending' },
    metadata: { source: 'issue', note: 'old' } };
  await store.registerWatch('c1', first);
  const next = { ...first, watchId: 'retry', projectId: '7', createdAt: new Date(11000).toISOString(),
    timeoutAt: new Date(200000).toISOString(), input: { ref: 'new' }, expected: { status: 'success' }, metadata: { note: 'new' } };
  expect(await store.registerWatch('c1', next)).toBe(first.watchId);
  const merged = { ...next, watchId: first.watchId, createdAt: first.createdAt, metadata: { source: 'issue', note: 'new' } };
  expect([...saved.values()]).toEqual([merged]);
  expect((await store.getCase('c1'))?.watches).toEqual([merged]);
  await store.registerWatch('c1', { ...next, targetSha: 'b'.repeat(40) });
  expect(saved.size).toBe(2);
});

it('formats both overdue producers and safely resumes legacy wakeups with absent or blank summaries', async () => {
  const now = new Date(10000), expired = new Date(9000);
  const watches: CaseWatch[] = ['timer', 'build', 'deploy', 'fourth'].map((targetId, i) => ({
    watchId: 'watch-' + i, kind: i ? 'adapter' : 'timer', adapterId: i ? 'ci' : undefined,
    targetId, timeoutAt: expired.toISOString(), createdAt: new Date(0).toISOString(),
  }));
  const { store, payloads } = watchFixture(now, watches);
  await store.enqueueOverdueWatchWakeups(now.toISOString());
  await store.expireOverdueWatches(0, now.toISOString());
  expect(payloads).toHaveLength(5);
  expect(payloads[0].summary).toContain('timer / timer、ci / build、ci / deploy等共 4 项');
  expect(payloads[0].summary).not.toContain('fourth');
  expect(payloads[0].summary).toContain('已超时');
  expect(payloads[1].summary).toBe(`约定的复查时间已到（timer，截止 ${expired.toISOString()}）。`);
  expect(payloads[2].summary).toBe(`等待已超时（ci / build，截止 ${expired.toISOString()}），结果仍未知。`);
  const client = { checkSpeakerAccess: async () => true,
    resolveWriteAudience: async () => ({ verified: true, level: 'internal' }) } as unknown as GitLabClient;
  const inputs: string[] = [];
  const events = relayEvents({ client, permissionDomain: 'ops', secret: 'hook-secret' }, () => true,
    async (_, input) => { inputs.push(input); }, async () => 0);
  const record = (await store.getCase('c1'))!;
  for (const payload of [...payloads, { timedOut: true }, { watches, summary: '   ' }]) {
    await events.handleWakeup(record, { kind: 'OVERDUE_POLL', payload } as ClaimedWakeup, async () => {});
  }
  expect(inputs.slice(0, 5)).toEqual(payloads.map(p => p.summary));
  expect(inputs.slice(5)).toEqual(Array(2).fill('收到异步唤醒事件，请核对当前等待状态。'));
  expect(inputs.join('')).not.toContain('undefined');
});

it('uses reconcile by default and lookupOnly in readOnly mode without advancing', async () => {
  const change = {
    id: 'D-AABBCCDD',
    effectId: 'e'.repeat(64),
  };
  const service = {
    status: vi.fn(async () => ({ execution: 'partial' as const, delivery: 'blocked' as const })),
    change: vi.fn(async () => change),
    voted: vi.fn(async () => true),
    advance: vi.fn(async () => ({ execution: 'confirmed' as const, delivery: 'done' as const })),
    lookupOnly: vi.fn(async () => ({ execution: 'partial' as const, delivery: 'blocked' as const })),
    reconcile: vi.fn(async () => ({ execution: 'confirmed' as const, delivery: 'done' as const })),
  } as unknown as ExecutorService;

  await reconcile(service, change.id);
  expect(service.reconcile).toHaveBeenCalledExactlyOnceWith(change.effectId);
  expect(service.lookupOnly).not.toHaveBeenCalled();
  await reconcile(service, change.id, { readOnly: true });
  expect(service.lookupOnly).toHaveBeenCalledExactlyOnceWith(change.effectId);
  expect(service.reconcile).toHaveBeenCalledOnce();
  expect(service.advance).not.toHaveBeenCalled();
});

it('isolates speakers in backfillVisibleHistory for internal threads and reports dev->main failures to GitLab', async () => {
  const client = {
    getDiscussion: vi.fn(async () => ({
      id: 'd1',
      notes: [
        { id: 1, author: { id: 10 }, internal: true, system: false, body: 'speaker 10 secret' },
        { id: 2, author: { id: 20 }, internal: true, system: false, body: 'speaker 20 private' },
        { id: 3, author: { id: 10 }, internal: false, system: false, body: 'public note' },
      ],
    })),
    createNote: vi.fn(async () => ({ id: 99 })),
    createCommitComment: vi.fn(async () => ({ note: 'ok' })),
  } as unknown as GitLabClient;
  const history = await backfillVisibleHistory(client, 1, { kind: 'issue', iid: 2 }, {
    internal: true, discussionId: 'd1', speakerId: 10,
  });
  expect(history.map(n => n.id)).toEqual([1]);

  await reportPromotionOutcome(client, {
    projectId: 1, sha: 'a'.repeat(40), outcome: 'conflict', sourceBranch: 'dev', targetBranch: 'main',
  });
  expect(client.createCommitComment).toHaveBeenCalledWith(1, 'a'.repeat(40), expect.stringContaining('conflict'));
  await reportPromotionOutcome(client, {
    projectId: 1, sha: 'a'.repeat(40), outcome: 'red', mrIid: 12, sourceBranch: 'dev', targetBranch: 'main',
  });
  expect(client.createNote).toHaveBeenCalledWith(1, { kind: 'mr', iid: 12 }, expect.stringContaining('red'), false);

  expect(mergeBotLabel(['env::prod', 'bot::working'], 'done')).toEqual(['env::prod', 'bot::done']);
  expect(formatTimestampInZone('2026-12-20T00:00:00Z', 'Asia/Shanghai')).toContain('2026-12-20 08:00:00');
});

it.each([
  ['session "session-abc" is already owned by an active write handle', 3000],
  ['SESSION_WRITER_BUSY', 3000],
  ['LAB_LIMIT', 3000],
  ['TRANSIENT_ERROR', 10_000],
  ['OUT_OF_SCOPE', null],
] as const)('releases retryable wakeups and settles permanent failures for %s', async (code, backoff) => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const claimNextWakeup = vi.fn().mockResolvedValueOnce({ caseId: 'c1', wakeupId: 'wk1', generation: 4 });
  const relay = {
    claimNextWakeup,
    getCase: async () => ({ permissionDomain: 'ops', originChannel: 'gitlab' }),
    markWakeupAdmitted: vi.fn(), settleWakeup: vi.fn(), releaseWakeupLease: vi.fn(async () => undefined),
  };
  const engine = createChannelEngine({
    channel: 'gitlab', permissionDomain: 'ops', relay: relay as unknown as RelayStore,
    handleWakeup: vi.fn().mockRejectedValue(Error(code)), deliverOutboxItem: vi.fn(), handleInboxItem: vi.fn(),
  });
  expect(await engine.drainWakeups()).toBe(1);
  const worker = claimNextWakeup.mock.calls[0][0];
  expect(warn).toHaveBeenCalledWith('WAKEUP_ADMIT_FAILED', 'wk1', code);
  if (backoff === null) {
    expect(relay.markWakeupAdmitted).toHaveBeenCalledExactlyOnceWith('wk1', worker, 4);
    expect(relay.settleWakeup).toHaveBeenCalledExactlyOnceWith('wk1', worker, 4);
    expect(relay.releaseWakeupLease).not.toHaveBeenCalled();
  } else {
    expect(relay.releaseWakeupLease).toHaveBeenCalledExactlyOnceWith('wk1', worker, 4, backoff, undefined, { errorCode: code });
    expect(relay.settleWakeup).not.toHaveBeenCalled();
  }
  await engine.close();
});

it('fires due timers and resourceKey pipeline watches BEFORE expireOverdueWatches archives them, and dispatches scheduled wakeups', async () => {
  const sha = 'a'.repeat(40);
  const callOrder: string[] = [];
  const watch: CaseWatch = {
    watchId: 'w1', kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab',
    resourceKey: 'svc.pipeline', projectId: '2', targetId: 'dev', targetSha: sha,
    createdAt: new Date(0).toISOString(), timeoutAt: new Date(Date.now() + 60_000).toISOString(),
  };
  const timerWatch: CaseWatch = {
    watchId: 'wt1', kind: 'timer', targetId: 'retry',
    createdAt: new Date(0).toISOString(), timeoutAt: new Date(Date.now() - 1000).toISOString(),
  };
  const watchRecord = {
    caseId: 'c1', permissionDomain: 'ops', originChannel: 'gitlab', originProjectId: '2',
    originTopic: 'issue/3', threadScope: 'timeline', speakerId: '7', audience: 'internal',
    internal: false, watches: [watch, timerWatch],
  };
  const schedRecord = {
    caseId: 'c-sched', permissionDomain: 'ops', originChannel: 'schedule', originProjectId: 'svc',
    originTopic: 'schedule/nightly', threadScope: 'default', speakerId: 'system:scheduler',
    audience: 'internal', internal: false, watches: [],
  };
  const schedWake: ClaimedWakeup = {
    wakeupId: 'wk-sched', caseId: 'c-sched', permissionDomain: 'ops', channel: 'schedule',
    dedupKey: 'schedule:slot1', kind: 'OVERDUE_POLL',
    state: 'READY', leaseOwner: 'w', leaseUntil: new Date(Date.now() + 60_000).toISOString(),
    generation: 1, dshMessageId: 'dsh-1', payload: { scheduleId: 'nightly', prompt: 'inspect now' },
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  let returnedSched = false;
  const satisfied: Array<{ watchId: string; payload: Record<string, unknown> }> = [];
  const admitted = vi.fn(async () => undefined);
  const settled = vi.fn(async () => undefined);
  const onScheduledWakeup = vi.fn(async () => undefined);
  const relay = {
    expireOverdueWatches: vi.fn(async () => { callOrder.push('expireOverdueWatches'); return 0; }),
    enqueueOverdueWatchWakeups: vi.fn(async () => { callOrder.push('enqueueOverdueWatchWakeups'); return 0; }),
    claimNextWakeup: vi.fn(async () => {
      if (returnedSched) return undefined;
      returnedSched = true;
      return schedWake;
    }),
    getCase: vi.fn(async (id: string) => id === 'c-sched' ? schedRecord : watchRecord),
    markWakeupAdmitted: admitted,
    settleWakeup: settled,
    watchingCases: vi.fn(async () => { callOrder.push('watchingCases'); return [watchRecord]; }),
    satisfyWatch: vi.fn(async (_c, watchId, input) => {
      callOrder.push('satisfyWatch:' + watchId);
      satisfied.push({ watchId, payload: input.payload });
    }),
  } as unknown as RelayStore;
  const onPipelineEvent = vi.fn(async () => 'unit test failed at line 42');
  const events = relayEvents({
    client: {} as GitLabClient,
    permissionDomain: 'ops',
    secret: 'hook-secret',
    relay,
    onPipelineEvent,
    onScheduledWakeup,
  }, () => true, async () => undefined, () => engine.drainWakeups());
  const engine = createChannelEngine({
    channel: 'gitlab',
    permissionDomain: 'ops',
    relay,
    wakeupChannels: ['gitlab', 'policy', 'schedule', 'webhook'],
    checkLiveWatch: async w => w.kind === 'timer'
      ? { terminal: true, summary: 'timer due' }
      : { terminal: true, summary: 'failed', data: { id: 12, sha, ref: 'dev', status: 'failed' } },
    canPollWatch: events.canPollWatch,
    formatWatchMatch: events.formatWatchMatch,
    handleWakeup: events.handleWakeup,
    deliverOutboxItem: async () => undefined,
    handleInboxItem: async () => undefined,
  });

  await engine.pollWatches();
  const scope = { permissionDomain: 'ops', channels: ['gitlab', 'policy', 'schedule', 'webhook'] };
  expect(relay.watchingCases).toHaveBeenCalledWith(scope);
  expect(relay.expireOverdueWatches).toHaveBeenCalledWith(0, undefined, 32, scope);
  expect(callOrder.indexOf('satisfyWatch:w1')).toBeGreaterThan(-1);
  expect(callOrder.indexOf('satisfyWatch:wt1')).toBeGreaterThan(-1);
  expect(callOrder.indexOf('satisfyWatch:wt1')).toBeLessThan(callOrder.indexOf('expireOverdueWatches'));
  expect(onPipelineEvent).toHaveBeenCalledOnce();
  expect(satisfied.find(s => s.watchId === 'w1')?.payload.cause).toContain('unit test failed at line 42');
  expect(onScheduledWakeup).toHaveBeenCalledOnce();
  expect(admitted).toHaveBeenCalledOnce();
  expect(settled).toHaveBeenCalledOnce();
  expect(relay.claimNextWakeup).toHaveBeenCalledWith(expect.any(String), expect.any(Number), undefined, {
    permissionDomain: 'ops',
    channels: ['gitlab', 'policy', 'schedule', 'webhook'],
  });
});

it('auto-approves eligible changes and enqueues ReconcileQueue when commit is pending', async () => {
  const receiptDir = makeTempDir('auto-change-');
  const notes: Array<{ id: number; body: string }> = [];
  const client = new GitLabClient({
    baseUrl: 'https://git.example', readToken: 'read-s', collabToken: 'write-s',
    async fetch(url, init) {
      const path = new URL(String(url)).pathname;
      if (path.includes('/members/all/')) return Response.json({ id: 7, state: 'active', access_level: 40, bot: false });
      if (path.endsWith('/projects/1')) return Response.json({ id: 1, visibility: 'private' });
      if (path.endsWith('/issues/2')) return Response.json({ iid: 2, author: { id: 7 }, title: 'go', confidential: false });
      if (init?.method === 'GET') return Response.json(notes);
      const body = JSON.parse(String(init?.body)).body;
      const note = { id: notes.length + 1, body, author: { id: 88 }, system: false, internal: false };
      notes.push(note);
      return Response.json(note);
    },
  });
  const reconcileQueue = {
    enqueue: vi.fn(async () => ({ inserted: true, job: {} })),
    claimNext: vi.fn(async () => undefined),
    settle: vi.fn(async () => undefined),
    reschedule: vi.fn(async () => undefined),
    expireOverdue: vi.fn(async () => 0),
  } as unknown as ReconcileQueue;
  const executor = {
    change: vi.fn(async () => ({
      owner: { permissionDomain: 'ops', channel: 'gitlab', projectId: 1, topic: 'issue/2',
        threadScope: 'timeline', speakerId: '7', audience: 'internal', internal: false },
      id: 'D-11223344', effectId: 'f'.repeat(64), operation: 'apply', payload: {},
      delegateReady: true,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    })),
    available: vi.fn(async () => [{ policy: { operation: 'apply', delegatedAutoApprove: true } }]),
    voted: vi.fn(async () => false),
    authorizeByPolicy: vi.fn(async () => 'grant-comp'),
    commit: vi.fn(async () => ({ execution: 'unknown' as const, delivery: 'blocked' as const })),
  };
  const brain = {
    executor,
    async ask(_room: Partition, _input: string, _verify: unknown, onChange: (id: string) => void) {
      onChange('D-11223344');
      return 'prepared change';
    },
  } as unknown as Colleague;
  const handle = webhook({
    client, brain, reconcileQueue, projectId: 1, botId: 88, permissionDomain: 'ops',
    signingKey: randomUUID(), cardKey: randomUUID(), secret: 'hook-secret', receiptDir,
  });
  expect(await handle({
    object_kind: 'issue', project: { id: 1 }, user: { id: 7 }, object_attributes: { id: 2, iid: 2, action: 'open' },
  })).toBe(204);
  expect(executor.authorizeByPolicy).toHaveBeenCalledExactlyOnceWith('D-11223344', 'apply');
  expect(reconcileQueue.enqueue).toHaveBeenCalledWith(expect.objectContaining({
    changeId: 'D-11223344', mode: 'lookup', permissionDomain: 'ops', channel: 'gitlab',
  }));
});

it('ingests signed generic webhooks, schedules cron fires via ScheduleFireStore, and runs WebhookImAdapter', async () => {
  const secret = 'generic-secret-' + randomUUID();
  const sources = loadWebhookSources({
    DETENT_WEBHOOK_SOURCES: JSON.stringify([{
      source: 'deploy-hook',
      auth: { kind: 'hmac-sha256', secretEnv: 'TEST_HOOK_SECRET' },
      binding: 'deployer',
      adapterId: 'deploy.status',
      eventIdPath: '/id',
      targetIdPath: '/service',
      statusPath: '/state',
    }]),
    TEST_HOOK_SECRET: secret,
  });
  const body = Buffer.from(JSON.stringify({ id: 'evt-1', service: 'api', state: 'ok' }));
  const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
  expect((await ingestGenericWebhook('deploy-hook', body, { 'x-webhook-signature': 'sha256=bad' }, sources, {
    permissionDomain: 'ops',
  })).status).toBe(403);
  const seen: string[] = [];
  expect((await ingestGenericWebhook('deploy-hook', body, { 'x-webhook-signature': sig }, sources, {
    permissionDomain: 'ops',
    onEvent: async (spec, env) => { seen.push(spec.source + ':' + env.eventKey); },
  })).status).toBe(204);
  expect(seen).toHaveLength(1);

  const slots = findDueSlots(
    { id: 'nightly', cron: '0 * * * *', prompt: 'check health', audience: 'internal', enabled: true },
    new Date('2026-12-20T00:59:00Z'),
    new Date('2026-12-20T02:01:00Z'),
  );
  expect(slots).toEqual(['2026-12-20T01:00:00.000Z', '2026-12-20T02:00:00.000Z']);

  const claimed = new Set<string>();
  const fireStore = {
    claimFire: vi.fn(async ({ projectId, scheduleId, scheduledFor }) => {
      const k = `${projectId}:${scheduleId}:${scheduledFor}`;
      if (claimed.has(k)) return { claimed: false, fireKey: k };
      claimed.add(k);
      return { claimed: true, fireKey: k };
    }),
    markDispatched: vi.fn(async () => undefined),
    markFailed: vi.fn(async () => undefined),
  } as unknown as ScheduleFireStore;
  const triggered: string[] = [];
  const sched = startScheduler({
    currentProjects: () => [{
      id: 'svc', owners: { project: ['1'] }, repositories: {}, resources: {}, environments: {}, httpSources: [],
      schedules: [{ id: 'hourly', cron: '0 * * * *', prompt: 'ping', audience: 'internal', enabled: true }],
    }],
    fireStore,
    permissionDomain: 'ops',
    now: () => new Date('2026-12-20T01:00:10Z'),
    tickMs: 60_000,
    onTrigger: async fire => { triggered.push(fire.scheduledFor); },
  });
  expect(await sched.tick()).toBe(1);
  expect(await sched.tick()).toBe(0);
  expect(triggered).toEqual(['2026-12-20T01:00:00.000Z']);
  await sched.close();

  const imSecret = 'im-secret-' + randomUUID();
  const sentRequests: Array<{ headers: Headers; body: string }> = [];
  const im = new WebhookImAdapter({
    outboundUrl: 'https://chat.example/webhook',
    signingSecret: imSecret,
    allowedWorkspaces: ['ws1'],
    allowedSenders: ['u1'],
    maxAudience: 'confidential',
    fetch: async (_url, init) => {
      sentRequests.push({ headers: new Headers(init?.headers), body: String(init?.body) });
      return Response.json({ externalMessageId: 'msg-42' });
    },
  });
  const sent = await im.sendMessage({ dedupKey: 'd1', workspaceId: 'ws1', threadId: 't1', body: 'token ' + imSecret });
  expect(sent.externalMessageId).toBe('msg-42');
  expect(sentRequests[0].body).not.toContain(imSecret);
  expect(im.verifyInboundSignature(Buffer.from(sentRequests[0].body), sentRequests[0].headers.get('x-detent-signature') ?? undefined)).toBe(true);
  expect(await im.verifySenderAccess('ws1', 'u1', 'internal')).toBe(true);
  expect(await im.verifySenderAccess('ws1', 'u1', 'restricted')).toBe(false);
  expect(im.shouldTrigger({
    channel: 'im', workspaceId: 'ws1', threadId: 't1', messageId: 'm1', senderId: 'u1',
    text: 'hi', mentionedBot: false, audience: 'internal', internal: false, timestamp: new Date().toISOString(),
  }, { requireMention: true })).toBe(false);
});

it('acquires, verifies, and releases SessionWriterLeaseStore and executes pinned-cli preset end-to-end', async () => {
  const sessionLeases = {
    acquire: vi.fn(async () => ({ sessionKey: 'k', writerOwner: 'w', sessionWriterEpoch: 7, leaseUntil: new Date(Date.now() + 60_000).toISOString() })),
    renew: vi.fn(async () => ({ sessionKey: 'k', writerOwner: 'w', sessionWriterEpoch: 7, leaseUntil: new Date(Date.now() + 60_000).toISOString() })),
    verify: vi.fn(async () => true),
    release: vi.fn(async () => undefined),
  } as unknown as SessionWriterLeaseStore;
  const openLabSpy = vi.spyOn(workspaceMod, 'openLab').mockResolvedValueOnce({
    expiresAt: Date.now() + 60_000,
    run: async (_input: string, commitments?: readonly string[], _deliveryId?: string, activeLease?: unknown) => {
      expect(commitments).toEqual(['change D-AABBCCDD (deploy): confirmed']);
      expect(activeLease).toEqual({ sessionKey: expect.any(String), writerOwner: 'w', epoch: 7 });
      await new Promise(r => setTimeout(r, 120));
      return { finishReason: 'completed', finalResponse: 'leased ok' };
    },
    clean: (s: string) => s,
    close: async () => undefined,
  } as unknown as Awaited<ReturnType<typeof workspaceMod.openLab>>);
  const brain = new Colleague({ apiKey: 'unused' }, undefined, undefined, undefined, {
    sessionLeases,
    writerOwner: 'w',
    writerLeaseMs: 3000,
    leaseRenewIntervalMs: 50,
    resolveCommitments: () => ['change D-AABBCCDD (deploy): confirmed'],
  });
  const room: Partition = {
    channel: 'cli', permissionDomain: 'ops', projectId: 'svc', topic: 'local',
    threadScope: 't1', speakerId: 'u1', audience: 'internal', internal: false,
  };
  expect(await brain.ask(room, 'hello', async () => true)).toBe('leased ok');
  expect(openLabSpy.mock.calls[0][0].activeLease).toEqual({ sessionKey: expect.any(String), writerOwner: 'w', epoch: 7 });
  expect(sessionLeases.acquire).toHaveBeenCalledOnce();
  expect(sessionLeases.renew).toHaveBeenCalled();
  expect(sessionLeases.verify).toHaveBeenCalledOnce();
  expect(sessionLeases.release).toHaveBeenCalledOnce();
  await brain.close();

  // Standalone create-project preset parses cleanly.
  const root = join(process.cwd(), 'examples/hub-presets/adapters');
  const createProj = loadAdapterModuleMeta(readFileSync(join(root, 'gitlab/create-project.mjs'), 'utf8'),
    { 'adapter.mjs': readFileSync(join(root, 'gitlab/adapter.mjs'), 'utf8') });
  expect(createProj.id).toBe('gitlab.create-project');

  // Execute the pinned-cli preset end-to-end through loadHubRepository -> synthesizeHubRegistrations -> admitCliRequest -> AdapterObserver.read.
  const cliDir = makeTempDir('pinned-cli-e2e-');
  const cliBin = join(cliDir, 'deploy-ctl');
  const secretToken = 'cli-secret-' + randomUUID();
  writeFileSync(cliBin, [
    '#!/bin/sh',
    'cmd="$1"',
    'if [ "$cmd" = "status" ]; then',
    '  printf \'{"revision":"v1.0.0","status":"ready","token":"%s"}\n\' "$SERVICE_TOKEN"',
    '  exit 0',
    'fi',
    'printf \'{"revision":"v1.2.3","status":"ready","args":"%s"}\n\' "$*"',
  ].join('\n'), { mode: 0o755 });
  chmodSync(cliBin, 0o755);

  const hubDir = makeTempDir('pinned-cli-hub-');
  mkdirSync(join(hubDir, 'projects'), { recursive: true });
  mkdirSync(join(hubDir, 'adapters/pinned-cli'), { recursive: true });
  writeFileSync(join(hubDir, 'adapters/pinned-cli/service-deploy.mjs'),
    readFileSync(join(root, 'pinned-cli/service-deploy.mjs'), 'utf8'));
  writeFileSync(join(hubDir, 'projects/api.yaml'), JSON.stringify({
    id: 'api',
    owners: { project: ['gitlab:7'] },
    resources: {
      svc: {
        binding: 'deploy-cli',
        type: 'service',
        identity: { namespace: 'prod', service: 'order-api' },
        allowedOperations: ['cli.service-deploy'],
      },
    },
    environments: {},
    repositories: {},
    httpSources: [],
  }));
  execFileSync('git', ['init', '-b', 'main', hubDir]);
  execFileSync('git', ['-C', hubDir, 'config', 'user.email', 'test@example.invalid']);
  execFileSync('git', ['-C', hubDir, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', hubDir, 'add', '.']);
  execFileSync('git', ['-C', hubDir, 'commit', '-m', 'init']);
  const sha = execFileSync('git', ['-C', hubDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

  const rawConns = JSON.parse(readFileSync(join(root, 'pinned-cli/connections.example.json'), 'utf8'));
  rawConns[0].binary = cliBin;
  const resolved = resolveConnection(connectionEnvelope.parse(rawConns[0]), { DEPLOY_CTL_TOKEN: secretToken });
  const connections = new Map([[resolved.envelope.binding, resolved]]);

  const hub = loadHubRepository(hubDir, sha, { connections }, {});
  const synth = synthesizeHubRegistrations(hub, {
    domain: 'ops',
    callerProjects: ['1'],
    defaultIdentityPrefix: 'gitlab:',
    defaultLevel: 'confidential',
    connections,
    stateDir: makeTempDir('pinned-cli-state-'),
    signingKey: randomUUID(),
    stop: { assertNotHeld: async () => 0 },
    secrets: new EphemeralSecretStore(),
    extraSecrets: [secretToken],
  });
  expect(synth.registrations).toHaveLength(1);
  expect(synth.unconfigured).toEqual([]);

  const admitted = admitCliRequest(resolved.envelope, {
    operationId: 'apply',
    effect: 'write',
    resourceType: 'service',
    resourceSlots: { namespace: 'prod', service: 'order-api' },
    args: ['apply', '--namespace', 'prod', '--service', 'order-api', '--tag', 'v1.2.3', '--dry-run=false', '--output', 'json'],
  });
  expect(admitted.args).toContain('v1.2.3');

  const adapter = hub.hubAdapters[0];
  const observer = new AdapterObserver({ connections, secrets: new EphemeralSecretStore(), extraSecrets: [secretToken] });
  const observed = await observer.read(
    { ...adapter, exports: ['reads'], meta: { ...adapter.meta, effect: 'read', input: {}, level: 'confidential' } },
    { namespace: 'prod', service: 'order-api' },
    {},
    'confidential',
  );
  expect(observed.status).toBe('ok');
  expect(JSON.stringify(observed)).toContain('v1.0.0');
  expect(JSON.stringify(observed)).not.toContain(secretToken);

  // Also run the real synthesized registration's baseline read() against the executable pinned-cli script.
  const baseline = await synth.registrations[0].endpoint.read();
  expect(baseline.version).toBe('v1.0.0');
  expect(JSON.stringify(baseline)).not.toContain(secretToken);
});

it('keeps channels/engine.ts vendor-neutral and enforces openCaseOnUnmatched, storm limits, scheduler cursors, and outbound audience checks', async () => {
  const engineSource = readFileSync(join(process.cwd(), 'channels/engine.ts'), 'utf8');
  expect(engineSource).not.toMatch(/\b(?:gitlab|jumpserver|jms|koko|argocd|github|jenkins|harbor|feishu|lark|helm|ansible)\b/i);

  const secret = 'generic-open-' + randomUUID();
  const sources = loadWebhookSources({
    DETENT_WEBHOOK_SOURCES: JSON.stringify([{
      source: 'alert-hook',
      auth: { kind: 'hmac-sha256', secretEnv: 'ALERT_HOOK_SECRET' },
      projectId: 'order-api',
      openCaseOnUnmatched: true,
      audience: 'internal',
      eventIdPath: '/id',
      targetIdPath: '/service',
      summaryPath: '/msg',
      maxUnattendedWakeups: 1,
      windowMs: 60_000,
    }]),
    ALERT_HOOK_SECRET: secret,
  });
  const enqueued: unknown[] = [];
  const relay = {
    findCasesByWatch: vi.fn(async () => []),
    ensureCase: vi.fn(async (input: { originTopic: string }) => ({ caseId: 'case-' + input.originTopic })),
    enqueueWakeup: vi.fn(async (w: unknown) => { enqueued.push(w); }),
  } as unknown as RelayStore;
  const limiter = new UnattendedWakeLimiter();
  const postAlert = (id: string) => {
    const body = Buffer.from(JSON.stringify({ id, service: 'checkout', msg: '5xx spike' }));
    const sig = 'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    return ingestGenericWebhook('alert-hook', body, { 'x-webhook-signature': sig }, sources, {
      relay, permissionDomain: 'ops', limiter,
    });
  };
  expect((await postAlert('e1')).status).toBe(204);
  expect((await postAlert('e2')).status).toBe(204);
  // First opens Case + enqueues WEBHOOK wakeup; second hits physical storm limiter.
  expect(enqueued).toHaveLength(1);
  expect(enqueued[0]).toMatchObject({ kind: 'WEBHOOK', payload: expect.objectContaining({ summary: '5xx spike' }) });

  const cursors = new Map<string, string>();
  const claimed = new Set<string>();
  const fireStore = {
    getCursor: vi.fn(async (k: string) => cursors.get(k)),
    setCursor: vi.fn(async (k: string, v: string) => { cursors.set(k, v); }),
    claimFire: vi.fn(async ({ projectId, scheduleId, scheduledFor }) => {
      const k = `${projectId}:${scheduleId}:${scheduledFor}`;
      if (claimed.has(k)) return { claimed: false, fireKey: k };
      claimed.add(k);
      return { claimed: true, fireKey: k };
    }),
    markDispatched: vi.fn(async () => undefined),
    markFailed: vi.fn(async () => undefined),
  } as unknown as ScheduleFireStore;
  let clock = new Date('2026-12-20T01:00:10Z');
  const triggered: string[] = [];
  const sched1 = startScheduler({
    currentProjects: () => [{
      id: 'svc', owners: { project: ['1'] }, repositories: {}, resources: {}, environments: {}, httpSources: [],
      schedules: [{ id: 'hourly', cron: '0 * * * *', prompt: 'ping', audience: 'internal', enabled: true }],
    }],
    fireStore,
    permissionDomain: 'ops',
    channel: 'im',
    now: () => clock,
    tickMs: 60_000,
    verifyOutbound: async () => true,
    onTrigger: async fire => { triggered.push(fire.scheduledFor); },
  });
  expect(await sched1.tick()).toBe(1);
  expect(fireStore.setCursor).toHaveBeenCalledOnce();
  await sched1.close();

  // Restart 2 hours later: persisted cursor recovers missed 02:00 and 03:00 windows.
  clock = new Date('2026-12-20T03:00:10Z');
  let allowOutbound = false;
  const sched2 = startScheduler({
    currentProjects: () => [{
      id: 'svc', owners: { project: ['1'] }, repositories: {}, resources: {}, environments: {}, httpSources: [],
      schedules: [{ id: 'hourly', cron: '0 * * * *', prompt: 'ping', audience: 'internal', enabled: true }],
    }],
    fireStore,
    permissionDomain: 'ops',
    channel: 'im',
    now: () => clock,
    tickMs: 60_000,
    verifyOutbound: async () => allowOutbound,
    onTrigger: async fire => { triggered.push(fire.scheduledFor); },
  });
  expect(await sched2.tick()).toBe(0);
  expect(fireStore.markFailed).toHaveBeenCalledWith(expect.any(String), expect.any(String), 'AUDIENCE_DENIED', expect.any(String));
  expect(triggered).toEqual(['2026-12-20T01:00:00.000Z']);
  allowOutbound = true;
  await sched2.close();
});

it('verifies signed-interaction approvals, SSH-signed hub commits, ArtifactStore historySync, repo remotes, and sealBackend delivery state', async () => {
  const secret = 'interaction-secret-' + randomUUID();
  const baseChange = {
    id: 'D-ABCDEF12',
    owner: { channel: 'im', permissionDomain: 'ops', projectId: 'ws1', topic: 'thread/t1', threadScope: 't1', speakerId: 'alice', audience: 'internal', internal: false },
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  } as unknown as Parameters<typeof signedInteractionApprovalVerifier>[0]['verifyApprover'] extends (p: infer P) => unknown ? (P extends { change: infer C } ? C : never) : never;
  const verifier = signedInteractionApprovalVerifier({
    signingSecret: secret,
    botId: 'bot',
    verifyApprover: async ({ approverId }) => approverId === 'alice',
  });
  const boundAt = Date.now() - 5000;
  const signed = signInteractionPayload({
    interactionId: 'int-1', changeId: 'D-ABCDEF12', approverId: 'alice', decision: 'approve',
    timestamp: new Date().toISOString(), workspaceId: 'ws1',
  }, secret);
  const ok = await verifier.verify({
    change: baseChange, thread: { id: 't1', root: 0, boundAt }, source: JSON.stringify(signed), challengeDigest: 'dig-1',
  });
  expect(ok).toEqual({ challengeDigest: 'dig-1', approverId: 'im:alice', approved: true, assurance: 'signed-interaction' });
  await expect(verifier.verify({
    change: baseChange, thread: { id: 't1', root: 0, boundAt },
    source: JSON.stringify({ ...signed, approverId: 'mallory' }), challengeDigest: 'dig-1',
  })).rejects.toThrow('UNVERIFIED_DECISION');
  const bobSigned = signInteractionPayload({
    interactionId: 'int-2', changeId: 'D-ABCDEF12', approverId: 'bob', decision: 'approve',
    timestamp: new Date().toISOString(), workspaceId: 'ws1',
  }, secret);
  await expect(verifier.verify({
    change: baseChange, thread: { id: 't1', root: 0, boundAt }, source: JSON.stringify(bobSigned), challengeDigest: 'dig-1',
  })).rejects.toThrow('INELIGIBLE');
  // Spoofed cross-channel identity prefix must fail closed.
  const spoofPrefixVerifier = signedInteractionApprovalVerifier({
    signingSecret: secret,
    verifyApprover: async () => true,
  });
  const spoofSigned = signInteractionPayload({
    interactionId: 'int-3', changeId: 'D-ABCDEF12', approverId: 'gitlab:alice', decision: 'approve',
    timestamp: new Date().toISOString(), workspaceId: 'ws1',
  }, secret);
  await expect(spoofPrefixVerifier.verify({
    change: baseChange, thread: { id: 't1', root: 0, boundAt }, source: JSON.stringify(spoofSigned), challengeDigest: 'dig-1',
  })).rejects.toThrow('INELIGIBLE');

  // Real SSH-signed commit verification via ssh-keygen + allowed_signers.
  const gitDir = makeTempDir('hub-ssh-sign-');
  const keyPath = join(gitDir, 'alice_ed25519');
  execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-q']);
  const pubKey = readFileSync(keyPath + '.pub', 'utf8').trim();
  const allowedSignersFile = join(gitDir, 'allowed_signers');
  writeFileSync(allowedSignersFile, `alice@example.invalid ${pubKey}\n`);
  const repoDir = join(gitDir, 'repo');
  mkdirSync(repoDir);
  const gitEnv = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: gitDir,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };
  execFileSync('git', ['init', '-b', 'main', repoDir], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'alice@example.invalid'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Alice'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'config', 'gpg.format', 'ssh'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'config', 'user.signingkey', keyPath], { env: gitEnv });
  writeFileSync(join(repoDir, 'README.md'), 'signed hub');
  execFileSync('git', ['-C', repoDir, 'add', '.'], { env: gitEnv });
  execFileSync('git', ['-C', repoDir, 'commit', '-S', '-m', 'signed init'], { env: gitEnv });
  const signedSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8', env: gitEnv }).trim();
  const revVerifier = createGitSignatureRevisionVerifier({
    allowedSignersFile,
    keyOwnerMap: { 'alice@example.invalid': 'im:alice' },
  });
  expect(await revVerifier.verify({ repoPath: repoDir, revision: signedSha, rootOwners: ['im:alice'] }))
    .toBeUndefined();
  expect(await revVerifier.verify({ repoPath: repoDir, revision: signedSha, rootOwners: ['im:bob'] }))
    .toBeUndefined();
  expect(await revVerifier.verify({ repoPath: repoDir, revision: signedSha, rootOwners: [] }))
    .toBeUndefined();

  // Cross-pod ArtifactStore historySync round-trip.
  const store = new ArtifactStore(makeTempDir('history-artifacts-'));
  const cursorMap = new Map<string, string>();
  const sync = createArtifactHistorySync(store, {
    getCursor: async k => cursorMap.get(k),
    setCursor: async (k, v) => { cursorMap.set(k, v); },
  }, 'ops', 'gitlab');
  const srcHist = makeTempDir('hist-src-');
  mkdirSync(join(srcHist, 'sessions'), { recursive: true });
  mkdirSync(join(srcHist, 'rooms'), { recursive: true });
  writeFileSync(join(srcHist, 'sessions/s1.jsonl'), '{"type":"msg","text":"remember"}\n');
  writeFileSync(join(srcHist, 'rooms/todo.json'), '["step-1"]');
  await sync.save('sess-1', srcHist);
  const dstHist = makeTempDir('hist-dst-');
  await sync.load('sess-1', dstHist);
  expect(readFileSync(join(dstHist, 'sessions/s1.jsonl'), 'utf8')).toContain('remember');
  expect(readFileSync(join(dstHist, 'rooms/todo.json'), 'utf8')).toBe('["step-1"]');
  // Symlink inside nested history dir must be rejected on restore.
  const evilHist = makeTempDir('hist-evil-');
  mkdirSync(join(evilHist, 'sessions'), { recursive: true });
  const targetFile = join(makeTempDir('hist-outside-'), 'victim.txt');
  writeFileSync(targetFile, 'intact');
  symlinkSync(targetFile, join(evilHist, 'sessions/s1.jsonl'));
  await expect(sync.load('sess-1', evilHist)).rejects.toThrow('UNSAFE_HISTORY_SYMLINK');
  expect(readFileSync(targetFile, 'utf8')).toBe('intact');

  // resolveRepoRemote supports both org/repo slugs and numeric IDs, and never leaks readToken to other origins or file://.
  const resolver = createRepoRemoteResolver({
    baseUrl: 'https://git.example/api/v4',
    readToken: 'tok',
    lookupProject: async pid => pid === 42 ? { pathWithNamespace: 'team/order-api', defaultBranch: 'main' } : undefined,
  });
  expect(await resolver({ project: 'svc', role: 'app', alias: 'app', projectId: 'org/service', defaultBranch: 'main' }))
    .toMatchObject({ remoteUrl: 'https://git.example/org/service.git', readToken: 'tok' });
  expect(await resolver({ project: 'svc', role: 'app', alias: 'app', projectId: 42, defaultBranch: 'main' }))
    .toMatchObject({ remoteUrl: 'https://git.example/team/order-api.git', readToken: 'tok' });
  expect((await resolver({ project: 'svc', role: 'app', alias: 'app', projectId: 'x', remoteUrl: 'https://evil.example/a/b.git', defaultBranch: 'main' }))?.readToken)
    .toBeUndefined();
  expect((await resolver({ project: 'svc', role: 'app', alias: 'app', projectId: 'file:///tmp/local.git', defaultBranch: 'main' }))?.readToken)
    .toBeUndefined();

  // tryDelegatedAutoApprove refuses when Case unattended budget is exhausted.
  const budgetExec = {
    change: async () => ({ id: 'D-12345678', operation: 'run', delegateReady: true, payload: {}, expiresAt: new Date(Date.now() + 60_000).toISOString() }),
    available: async () => [{ policy: { operation: 'run', delegatedAutoApprove: true } }],
    voted: async () => false,
    authorizeByPolicy: vi.fn(async () => 'grant'),
    commit: vi.fn(async () => ({ execution: 'confirmed' })),
  } as unknown as ExecutorService;
  const exhausted = await tryDelegatedAutoApprove({
    executor: budgetExec,
    changeId: 'D-12345678',
    room: { channel: 'gitlab', permissionDomain: 'ops', projectId: 1, topic: 'issue/1', threadScope: 'timeline', speakerId: '7', audience: 'internal', internal: false },
    caseRecord: {
      caseId: 'c1', permissionDomain: 'ops', originChannel: 'gitlab', originProjectId: '1', originTopic: 'issue/1',
      threadScope: 'timeline', speakerId: '7', audience: 'internal', internal: false, sessionId: 's1',
      sessionWriterEpoch: 1, status: 'ACTIVE', watches: [], dueAt: null,
      budget: { repairCommits: 4, maxRepairCommits: 4, failureFingerprints: {}, maxRepeatedFingerprint: 2, startedAt: new Date().toISOString(), maxElapsedMs: 60_000 },
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    },
  });
  expect(exhausted).toEqual({ attempted: false, confirmed: false });
  expect(budgetExec.authorizeByPolicy).not.toHaveBeenCalled();

  // deliveries() persists .rejected / .source in sealBackend instead of local receiptDir files.
  const sealRows = new Map<string, { body: string; mac: string }>();
  const fakeSealBackend: SealBackend = {
    async putOnce(id, body, mac) { if (sealRows.has(id)) throw Object.assign(Error('DUP'), { code: 'ER_DUP_ENTRY' }); sealRows.set(id, { body, mac }); },
    async putReplace(id, body, mac) { sealRows.set(id, { body, mac }); },
    async get(id) { return sealRows.get(id); },
    async has(id) { return sealRows.has(id); },
    async retire(id) { sealRows.delete(id); },
    async putFence() {},
  };
  const receiptDir = makeTempDir('seal-receipts-');
  const glClient = {
    getIssue: async () => ({ iid: 2, confidential: false }),
    resolveWriteAudience: async () => ({ verified: true, level: 'internal', internal: false }),
    humanMember: async () => true,
    replyDiscussion: async () => ({ id: 99 }),
  } as unknown as GitLabClient;
  const changeObj = {
    id: 'D-99887766', operation: 'op', target: 't', level: 'internal' as const, units: 1,
    owner: { channel: 'gitlab', permissionDomain: 'ops', projectId: 1, topic: 'issue/2', threadScope: 'timeline', speakerId: '7', audience: 'internal' as const, internal: false },
  };
  const execSvc = {
    change: async () => changeObj,
    thread: async () => ({ id: 'disc-1', root: 10, boundAt: 0 }),
    voted: async () => false,
  } as unknown as ExecutorService;
  const del = deliveries({
    client: glClient, projectId: 1, botId: 88, signingKey: randomUUID(), cardKey: randomUUID(),
    permissionDomain: 'ops', receiptDir, sealBackend: fakeSealBackend,
  }, execSvc);
  await del.reply('D-99887766', 'reject', { ...changeObj.owner, threadScope: 'discussion/disc-1' }, 12, async () => undefined);
  expect(sealRows.has('D-99887766.rejected')).toBe(true);
  await expect(del.reply('D-99887766', 'approve', { ...changeObj.owner, threadScope: 'discussion/disc-1' }, 13, async () => undefined))
    .rejects.toThrow('ALREADY_REJECTED');
  // Concurrent confidential approval issue creation claims write-once route seal so createIssue runs once.
  const createIssue = vi.fn(async () => {
    await new Promise(r => setTimeout(r, 20));
    return { iid: 55, confidential: true, project_id: 1 };
  });
  const restrictClient = {
    getIssue: async () => ({ iid: 55, confidential: true }),
    resolveWriteAudience: async () => ({ verified: true, level: 'restricted', internal: false }),
    createIssue,
    createDiscussion: async () => { throw Error('STOP_AFTER_ROUTE'); },
  } as unknown as GitLabClient;
  const restrictChange = {
    ...changeObj,
    id: 'D-11223355',
    level: 'restricted' as const,
    owner: { ...changeObj.owner, audience: 'internal' as const },
  };
  const restrictExec = {
    change: async () => restrictChange,
    bound: async () => false,
  } as unknown as ExecutorService;
  const restrictDel = deliveries({
    client: restrictClient, projectId: 1, botId: 88, signingKey: randomUUID(), cardKey: randomUUID(),
    permissionDomain: 'ops', receiptDir, sealBackend: fakeSealBackend,
  }, restrictExec);
  const outcomes = await Promise.allSettled([
    restrictDel.preview('D-11223355', restrictChange.owner, async () => undefined, false),
    restrictDel.preview('D-11223355', restrictChange.owner, async () => undefined, false),
  ]);
  expect(outcomes.every(o => o.status === 'rejected')).toBe(true);
  expect(createIssue).toHaveBeenCalledTimes(1);
  expect(readdirSync(receiptDir)).toEqual([]);
});

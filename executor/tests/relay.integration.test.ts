import { expect, it } from 'vitest';
import { loadSqlMigrations } from '../../storage/src/index.ts';
import { createTestDatabase } from '../../storage/tests/mysql-harness.ts';
import { MAX_SELF_REPAIR_ATTEMPTS, type ExecutionReceipt } from '../contracts.ts';
import {
  DeliveryOutbox, MysqlSealStore, MysqlWebhookInbox, ReconcileQueue, ScheduleFireStore, SessionWriterLeaseStore,
} from '../relay/control-plane.ts';
import { RELAY_MIGRATIONS_DIR } from '../relay/migrations.ts';
import { RelayStore, type CaseWatch } from '../relay/store.ts';

const migrations = [{ domain: 'relay', dir: RELAY_MIGRATIONS_DIR }];
const identity = { permissionDomain: 'team', originChannel: 'im', originProjectId: 'app', originTopic: 'topic',
  threadScope: 'thread', speakerId: 'alice', audience: 'internal', internal: false, sessionId: 'session' } as const;
const scope = { permissionDomain: identity.permissionDomain, channels: [identity.originChannel] };
const start = '2026-01-02T12:00:00.000Z';
const next = '2026-01-02T12:00:01.000Z';

it('loads one fresh ten-table schema and checks all SQL statement boundaries', () => {
  const files = loadSqlMigrations(RELAY_MIGRATIONS_DIR);
  expect(files.map(f => f.id)).toEqual(['001_init']);
  expect(files[0].statements).toHaveLength(10);
  for (const sql of files[0].statements) {
    expect(sql).toMatch(/^CREATE TABLE \w+ \([\s\S]+\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin$/);
    expect(sql).not.toMatch(/ALTER\s+TABLE|,\s*\)/i);
    expect(sql.split('(')).toHaveLength(sql.split(')').length);
  }
});

it.concurrent('fences independent session writers and inbox leases, and scopes exact receipt delivery', async () => {
  const db = await createTestDatabase(migrations);
  try {
    const relay = new RelayStore(db.client), peer = new RelayStore(db.peer);
    const c = await relay.ensureCase(identity);
    expect(c.budget.maxRepairCommits).toBe(MAX_SELF_REPAIR_ATTEMPTS);
    const writers = new SessionWriterLeaseStore(db.client);
    const lease = await writers.acquire('s', 'a', 1000, start, { caseId: c.caseId });
    await expect(writers.acquire('s', 'b', 1000, start)).rejects.toThrow('SESSION_WRITER_BUSY');
    const takeover = await writers.acquire('s', 'b', 1000, next, { caseId: c.caseId });
    await writers.release('s', 'a', lease.sessionWriterEpoch, next);
    expect(await writers.verify('s', 'b', takeover.sessionWriterEpoch, next)).toBe(true);
    expect((await relay.getCase(c.caseId))?.sessionWriterEpoch).toBeGreaterThan(lease.sessionWriterEpoch);

    const receipt: ExecutionReceipt = { proposalId: 'D-ABCD1234', effectId: 'e'.repeat(64), requestDigest: 'd'.repeat(64),
      status: 'unknown', appliedCount: 0, totalCount: 1, summary: 'unconfirmed', output: 'x'.repeat(65536), executedAt: start };
    const input = { caseId: c.caseId, kind: 'APPROVAL_SETTLED' as const, dedupKey: 'settled',
      payload: { source: 'gateway', summary: receipt.summary, receipt } };
    const saved = await Promise.all([relay.enqueueWakeup(input), peer.enqueueWakeup(input)]);
    expect(saved.filter(item => item.inserted)).toHaveLength(1);
    expect(await relay.claimNextWakeup('a', 1000, start, { ...scope, channels: ['elsewhere'] })).toBeUndefined();
    expect(await relay.claimNextWakeup('a', 1000, start, { ...scope, permissionDomain: 'other' })).toBeUndefined();
    const first = (await relay.claimNextWakeup('a', 1000, start, scope))!;
    await relay.markWakeupAdmitted(first.wakeupId, 'a', first.generation, start);
    const second = (await peer.claimNextWakeup('b', 1000, next, scope))!;
    expect(second.payload.receipt).toStrictEqual(receipt);
    expect(second.dshMessageId).toBe(first.dshMessageId);
    await expect(relay.settleWakeup(first.wakeupId, 'a', first.generation, undefined, next)).rejects.toThrow('STALE_WAKEUP_LEASE');
    await peer.settleWakeup(second.wakeupId, 'b', second.generation, undefined, next);
    const scheduled = await relay.ensureCase({ ...identity, originChannel: 'schedule', threadScope: 'daily', sessionId: 'daily' });
    await relay.enqueueWakeup({ ...input, caseId: scheduled.caseId, dedupKey: 'daily' });
    const filter = { ...scope, channels: ['schedule'] };
    expect(await relay.claimNextWakeup('a', 1000, start, { ...filter, schedules: [] })).toBeUndefined();
    expect(await relay.claimNextWakeup('a', 1000, start, { ...filter, schedules: [{ projectId: 'app', id: 'other' }] }))
      .toBeUndefined();
    expect(await peer.claimNextWakeup('b', 1000, start, { ...filter, schedules: [{ projectId: 'app', id: 'daily' }] }))
      .toMatchObject({ caseId: scheduled.caseId });

    const busy = await relay.ensureCase({ ...identity, threadScope: 'busy', sessionId: 'busy' });
    const webhook = { kind: 'WEBHOOK' as const, payload: { source: 'test', summary: 'normal' } };
    // Give lower tiers earlier timestamps, independent of the database clock's precision.
    for (const [index, event] of [
      { ...input, caseId: busy.caseId, dedupKey: 'busy' },
      { ...webhook, caseId: scheduled.caseId, dedupKey: 'schedule' },
      { ...webhook, caseId: c.caseId, dedupKey: 'normal' },
      { ...input, dedupKey: 'approval' },
    ].entries()) {
      const { wakeup } = await relay.enqueueWakeup(event);
      await db.client.execute('UPDATE inbox_wakeups SET created_at=? WHERE wakeup_id=?',
        ['2026-01-02 11:00:0' + index + '.000', wakeup.wakeupId]);
    }
    const ready = { ...scope, channels: ['im', 'schedule'], excludeCaseIds: [busy.caseId] };
    for (const dedupKey of ['approval', 'normal', 'schedule']) {
      expect(await relay.claimNextWakeup('a', 1000, start, ready)).toMatchObject({ dedupKey });
    }
    expect(await relay.claimNextWakeup('a', 1000, start, ready)).toBeUndefined();
    expect(await peer.claimNextWakeup('b', 1000, start, scope)).toMatchObject({ caseId: busy.caseId, dedupKey: 'busy' });
  } finally { await db.close(); }
});

it.concurrent('locks the review budget across writers and holds background callbacks until settlement', async () => {
  const db = await createTestDatabase(migrations);
  try {
    const relay = new RelayStore(db.client), peer = new RelayStore(db.peer);
    const { caseId } = await relay.ensureCase(identity);
    const rounds = await Promise.all([relay.advanceReviewRound(caseId), peer.advanceReviewRound(caseId)]);
    expect(rounds.sort()).toEqual([1, 2]);
    expect((await peer.ensureCase(identity)).budget.reviewRound).toBe(2);
    const rejected = Array.from({ length: 9 }, (_, i) => String(i).repeat(64));
    for (const id of rejected) await relay.recordRejectedDigest(caseId, id, 'x'.repeat(100));
    const budget = (await peer.getCase(caseId))!.budget;
    expect(budget.reviewRound).toBe(0);
    expect(Object.keys(budget.rejectedDigests!)).toEqual(rejected.slice(1));
    expect(budget.rejectedDigests?.[rejected[1]]).toBe('x'.repeat(64));
    await peer.advanceReviewRound(caseId);
    await relay.resetReviewCycle(caseId);
    expect((await relay.getCase(caseId))?.budget).toEqual(budget);
    await peer.clearRejectedDigests(caseId);
    expect((await relay.getCase(caseId))?.budget.rejectedDigests).toBeUndefined();
    const payload = { source: 'test', summary: 'guard' };
    await relay.enqueueWakeup({ caseId, kind: 'WEBHOOK', dedupKey: 'background', payload });
    await relay.markCaseWaitingApproval(caseId);
    await relay.registerWatch(caseId, { watchId: 'new', kind: 'timer', targetId: 'test', createdAt: start, timeoutAt: next });
    expect((await peer.getCase(caseId))?.status).toBe('WAITING_APPROVAL');
    expect(await peer.findCasesByWatch({ ...scope, kind: 'timer', targetId: 'test' })).toMatchObject([{ caseId }]);
    expect(await peer.claimNextWakeup('peer', 1000, start, scope)).toBeUndefined();
    await relay.enqueueWakeup({ caseId, kind: 'APPROVAL_SETTLED', dedupKey: 'decision', payload });
    expect(await peer.claimNextWakeup('peer', 1000, start, scope)).toMatchObject({ dedupKey: 'decision' });
    expect(await relay.claimNextWakeup('worker', 1000, start, { caseId })).toBeUndefined();
    await relay.reopenWaitingCase(caseId);
    expect((await peer.getCase(caseId))?.status).toBe('WATCHING');
    expect(await peer.claimNextWakeup('peer', 1000, start, scope)).toMatchObject({ dedupKey: 'background' });
    await relay.markCaseWaitingApproval(caseId);
    await peer.cancelWatch(caseId, 'new');
    expect((await relay.getCase(caseId))?.status).toBe('WAITING_APPROVAL');
    await peer.reopenWaitingCase(caseId);
    expect((await relay.getCase(caseId))?.status).toBe('ACTIVE');
  } finally { await db.close(); }
});

it.concurrent('settles all and any barriers independently, and charges a maximum of three distinct repairs', async () => {
  const db = await createTestDatabase(migrations);
  try {
    const relay = new RelayStore(db.client);
    const c = await relay.ensureCase(identity);
    const watches = (['gitlab_pipeline', 'gitlab_mr', 'timer', 'http_poll'] as const).map((kind, i): CaseWatch => ({
      watchId: 'watch-' + i, kind, targetId: String(i + 1), projectId: 2, repo: 'group/app', serviceId: 'api',
      createdAt: start, timeoutAt: next, barrier: i < 2 ? { groupId: 'a', mode: 'all' } : { groupId: 'b', mode: 'any' },
    }));
    await relay.registerWatches(c.caseId, watches);
    expect(await relay.listOpenWatches(64, scope)).toHaveLength(4);
    expect(await relay.listDueOrOverdueWatches(start, 64, scope)).toHaveLength(0);
    expect(await relay.listDueOrOverdueWatches(start, 64, { ...scope, includeKind: 'http_poll' }))
      .toMatchObject([{ watch: { kind: 'http_poll' }, timedOut: false }]);
    expect(await relay.listOpenWatches(64, { ...scope, channels: [] })).toHaveLength(0);
    expect(await relay.findCasesByWatch({ ...scope, kind: 'gitlab_pipeline', repo: 'group/app' })).toHaveLength(1);
    const match = (id: string) => relay.satisfyWatch(c.caseId, id, {
      kind: 'WATCH_MATCH', dedupKey: id, payload: { source: 'test', summary: id },
    });
    expect((await match('watch-0')).inserted).toBe(false);
    expect((await match('watch-1')).inserted).toBe(true);
    expect((await match('watch-2')).inserted).toBe(true);
    expect((await match('watch-3')).inserted).toBe(false);
    expect((await relay.getCase(c.caseId))?.watches).toHaveLength(0);
    const repair = (id: string) => relay.enqueueRepairWakeup({ caseId: c.caseId, kind: 'PIPELINE_FAILED',
      dedupKey: id, payload: { source: 'ci', summary: 'failure' } }, id);
    const repairs = await Promise.all(['a', 'a', 'b', 'c', 'd'].map(repair));
    expect(repairs.filter(result => result.inserted)).toHaveLength(3);
    expect((await relay.getCase(c.caseId))?.status).toBe('BLOCKED');
  } finally { await db.close(); }
});

it.concurrent('claims scoped reconciliation, webhook, outbox and schedule work and renews seal ownership', async ({ expect }) => {
  const db = await createTestDatabase(migrations);
  try {
    const queue = new ReconcileQueue(db.client), outbox = new DeliveryOutbox(db.client);
    const common = { permissionDomain: 'team', channel: 'im', nowIso: start };
    const inbox = new MysqlWebhookInbox(db.client, common), fires = new ScheduleFireStore(db.client);
    const job = { ...common, effectId: 'e'.repeat(64), proposalId: 'D-ABCD1234', mode: 'lookup' as const, expiresAt: next };
    expect((await queue.enqueue(job)).inserted).toBe(true);
    expect((await queue.enqueue(job)).inserted).toBe(false);
    expect(await queue.claimNext('worker', 1000, next, { channels: ['cli'] })).toBeUndefined();
    const claimed = (await queue.claimNext('worker', 1000, next, scope))!;
    expect(claimed.proposalId).toBe(job.proposalId);
    await queue.settle(claimed.jobId, 'worker', 'unknown', 'EXPIRED', next);
    const data = { ...common, destination: 'thread', kind: 'reply' as const, payload: { body: 'ok' }, dedupKey: 'once' };
    await outbox.enqueue(data);
    expect((await outbox.enqueue({ ...data, permissionDomain: 'other' })).inserted).toBe(true);
    const sent = (await outbox.claimNext('worker', 1000, start, scope))!;
    await outbox.markSent(sent.outboxId, 'worker', 'external', start);
    expect(await inbox.submit('event', data, start, 'im')).toMatchObject({ status: 'accepted' });
    expect(await inbox.submit('event', data, start, 'im')).toMatchObject({ status: 'duplicate' });
    expect(await inbox.claimNext('worker', 1000, start, 'another')).toBeUndefined();
    for (const other of [{ ...common, permissionDomain: 'other' }, { ...common, channel: 'cli' }]) {
      const isolated = new MysqlWebhookInbox(db.client, other);
      expect(await isolated.claimNext('worker', 1000, start, 'im')).toBeUndefined();
      expect(await isolated.submit('event', data, start, 'im')).toMatchObject({ status: 'accepted' });
    }
    expect(await inbox.claimNext('worker', 1000, start, 'im')).toMatchObject({ createdAt: start });
    await inbox.markDone('event', 'worker', false, start);
    const fire = { ...common, owner: 'worker', scheduleId: 'hourly', projectId: 'app', scheduledFor: start };
    const first = await fires.claimFire(fire);
    expect((await fires.claimFire(fire)).claimed).toBe(false);
    await fires.markDispatched(first.fireKey, 'worker', undefined, start);
    await fires.setCursor('cursor', next, common, start);
    expect(await fires.getCursor('cursor', common)).toBe(next);
    const seals = new MysqlSealStore(db.client);
    await seals.withLock('resource', async lease => {
      const version = async () => Number((await db.client.query("SELECT version FROM control_seals WHERE seal_id LIKE 'lock:%'"))[0].version);
      expect(await version()).toBe(1);
      await expect.poll(version, { timeout: 15000, interval: 500 }).toBeGreaterThan(1);
      lease!.assertHeld();
    });
  } finally { await db.close(); }
});

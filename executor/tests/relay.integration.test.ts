import { createHash } from 'node:crypto';
import { expect, it, type TestContext } from 'vitest';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { RELAY_MIGRATIONS_DIR, RelayStore, type CaseWatch } from '../index.ts';

const input = { permissionDomain: 'ops', originChannel: 'gitlab', originProjectId: '12', originTopic: 'issue/9',
  threadScope: 'timeline', speakerId: '7', audience: 'internal', internal: false, sessionId: 'session-9' };
const at = (ms: number) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const watch: CaseWatch = { watchId: 'pipeline', kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab', projectId: 12, targetId: '49',
  targetSha: 'b'.repeat(40), createdAt: at(0), timeoutAt: at(5000) };
const event = { kind: 'WATCH_MATCH' as const, dedupKey: 'event-49', payload: { id: 49 } };

async function setup({ onTestFinished }: TestContext) {
  const db = await createTestDatabase([{ domain: 'relay', dir: RELAY_MIGRATIONS_DIR }]);
  onTestFinished(() => db.close());
  const store = new RelayStore(db.client), other = new RelayStore(db.createClient());
  const c = await store.ensureCase(input);
  return { store, other, c, caseId: c.caseId, db };
}

it('isolates cases by principal and audience and preserves the original session on retries', async ctx => {
  const { store, other, c, caseId, db } = await setup(ctx);
  expect((await db.client.query(`SELECT TABLE_NAME AS name FROM information_schema.tables
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME <> 'detent_schema_migrations' AND ENGINE='InnoDB'`))
    .map(r => r.name).sort()).toEqual([
      'cases', 'control_seals', 'delivery_outbox', 'inbox_wakeups',
      'reconcile_jobs', 'schedule_fires', 'session_writer_leases', 'watches', 'webhook_inbox',
    ]);
  expect(c).toMatchObject({ ...input, status: 'ACTIVE', watches: [], dueAt: null, budget: { repairCommits: 0,
    maxRepairCommits: 3, maxRepeatedFingerprint: 2, maxElapsedMs: 2700000, failureFingerprints: {} } });
  expect(await other.ensureCase({ ...input, sessionId: 'new' })).toEqual(c);
  expect((await other.ensureCase({ ...input, internal: true })).caseId).not.toBe(caseId);
  await expect(other.ensureCase({ ...input, caseId, speakerId: 'other' })).rejects.toThrow('CASE_BINDING_MISMATCH');
  expect(await store.getCase('missing')).toBeUndefined();
});

it('replaces watches, rolls back failed consumption and persists one stable wakeup', async ctx => {
  const { store, other, c, caseId } = await setup(ctx);
  await store.registerWatch(caseId, watch);
  await store.registerWatch(caseId, { ...watch, timeoutAt: at(3000) });
  await store.registerWatch(caseId, { ...watch, watchId: 'timer', kind: 'timer', timeoutAt: at(7000) });
  expect(await other.getCase(caseId)).toMatchObject({ status: 'WATCHING', dueAt: at(3000) });
  const filter = { kind: watch.kind, adapterId: watch.adapterId, binding: watch.binding, targetId: watch.targetId, projectId: 12 };
  expect(await other.findCasesByWatch({ ...filter, projectId: 5 })).toEqual([]);
  expect(await other.findCasesByWatch({ ...filter, binding: 'other' })).toEqual([]);
  expect(await other.findCasesByWatch({ ...filter, adapterId: 'other' })).toEqual([]);
  expect(await other.findCasesByWatch({ ...filter, targetId: 'other', sha: watch.targetSha })).toHaveLength(1);
  expect(await other.findCasesByWatch({ sha: watch.targetSha })).toHaveLength(1);
  expect(await other.findCasesByWatch(filter)).toHaveLength(1);
  await expect(store.satisfyWatch(caseId, watch.watchId, { ...event, payload: { x: 'x'.repeat(32768) } }))
    .rejects.toThrow('STORAGE_PAYLOAD_TOO_LARGE');
  expect((await other.getCase(caseId))?.watches).toHaveLength(2);
  const { inserted, wakeup } = await other.satisfyWatch(caseId, watch.watchId, event);
  expect(inserted).toBe(true);
  expect(wakeup).toMatchObject({ ...event, state: 'READY', caseId, generation: 0,
    dshMessageId: createHash('sha256').update(c.sessionId + '\n' + wakeup.wakeupId).digest('hex') });
  expect(await store.satisfyWatch(caseId, watch.watchId, event)).toEqual({ inserted: false, wakeup });
  expect(await store.getCase(caseId)).toMatchObject({ watches: [{ watchId: 'timer' }], dueAt: at(7000) });
  await store.satisfyWatch(caseId, 'timer', { ...event, dedupKey: 'timer' });
  expect(await other.getCase(caseId)).toMatchObject({ watches: [], dueAt: null, status: 'ACTIVE' });
  await expect(store.satisfyWatch(caseId, 'missing', { ...event, dedupKey: 'new' })).rejects.toThrow('WATCH_NOT_FOUND');
  expect((await store.enqueueWakeup({ ...event, caseId, dedupKey: 'new' })).inserted).toBe(true);
});

it('fences lease holders before and after admission and reuses the DSH message on takeover', async ctx => {
  const { store, other, caseId } = await setup(ctx);
  const args = { ...event, kind: 'WEBHOOK' as const, caseId };
  const pair = await Promise.all([store.enqueueWakeup(args), other.enqueueWakeup(args)]);
  expect(pair.filter(r => r.inserted)).toHaveLength(1);
  const { wakeupId, dshMessageId } = pair[0].wakeup;
  expect(pair[0].wakeup).toEqual(pair[1].wakeup);
  const second = await store.ensureCase({ ...input, caseId: 'second' });
  await expect(store.enqueueWakeup({ ...args, caseId: second.caseId })).rejects.toThrow('WAKEUP_BINDING_MISMATCH');
  const claims = await Promise.all([store.claimNextWakeup('a', 500, at(0)), other.claimNextWakeup('b', 500, at(0))]);
  expect(claims.filter(Boolean)).toHaveLength(1);
  const first = claims.find(w => w)!;
  expect(first).toMatchObject({ state: 'READY', generation: 1, leaseUntil: at(500) });
  await expect(store.settleWakeup(wakeupId, first.leaseOwner, 1, 'DONE', at(100))).rejects.toThrow('INVALID_WAKEUP_TRANSITION');
  await expect(store.markWakeupAdmitted(wakeupId, first.leaseOwner, 1, at(500))).rejects.toThrow('STALE_WAKEUP_LEASE');
  expect(await other.claimNextWakeup('c', 500, at(500))).toMatchObject({ generation: 2, state: 'READY', dshMessageId });
  await expect(store.markWakeupAdmitted(wakeupId, 'c', 1, at(510))).rejects.toThrow('STALE_WAKEUP_LEASE');
  await expect(store.markWakeupAdmitted(wakeupId, 'd', 2, at(510))).rejects.toThrow('STALE_WAKEUP_LEASE');
  for (let i = 0; i < 2; i++) await other.markWakeupAdmitted(wakeupId, 'c', 2, at(510));
  expect(await store.claimNextWakeup('d', 500, at(999))).toBeUndefined();
  expect(await store.claimNextWakeup('d', 500, at(1000))).toMatchObject({ generation: 3, state: 'ADMITTED', dshMessageId });
  await expect(other.settleWakeup(wakeupId, 'c', 2, 'BLOCKED', at(1010))).rejects.toThrow('STALE_WAKEUP_LEASE');
  await store.markWakeupAdmitted(wakeupId, 'd', 3, at(1010));
  await store.settleWakeup(wakeupId, 'd', 3, 'DONE', at(1020));
  expect(await other.getCase(caseId)).toMatchObject({ status: 'DONE' });
  expect((await other.enqueueWakeup(args)).wakeup).toMatchObject({ state: 'SETTLED', leaseUntil: null });
  expect(await other.claimNextWakeup('e', 500, at(2500))).toBeUndefined();
});

it('polls overdue cases once per due date even with competing pollers', async ctx => {
  const { store, other, caseId } = await setup(ctx);
  await store.registerWatch(caseId, watch);
  expect(await other.enqueueOverdueWatchWakeups(at(4999))).toBe(0);
  const count = await Promise.all([store.enqueueOverdueWatchWakeups(at(5000)), other.enqueueOverdueWatchWakeups(at(5000))]);
  expect(count.sort()).toEqual([0, 1]);
  expect(await store.claimNextWakeup('a', 500, at(5100))).toMatchObject({
    kind: 'OVERDUE_POLL', dedupKey: 'overdue:' + caseId + ':' + at(5000) });
  expect(await other.getCase(caseId)).toMatchObject({ status: 'WATCHING', dueAt: at(65000), watches: [watch] });
  expect(await other.enqueueOverdueWatchWakeups(at(64999))).toBe(0);
  expect(await store.enqueueOverdueWatchWakeups(at(65000))).toBe(1);
});

it('charges repair attempts atomically and blocks at each independent limit', async ctx => {
  const { store, other, caseId } = await setup(ctx);
  const results = await Promise.all(['a','b','c','d'].map((f, i) => (i % 2 ? store : other).recordRepairAttempt(caseId, f)));
  expect(results.filter(r => r.allowed)).toHaveLength(3);
  expect(results.find(r => !r.allowed)).toMatchObject({ reason: 'MAX_REPAIR_COMMITS', budget: { repairCommits: 3 } });
  expect((await other.getCase(caseId))?.status).toBe('BLOCKED');
  await store.ensureCase({ ...input, caseId: 'repeat' });
  for (let i = 1; i <= 2; i++) expect(await store.recordRepairAttempt('repeat', 'same')).toMatchObject({
    allowed: true, budget: { repairCommits: i, failureFingerprints: { same: i } } });
  expect(await other.recordRepairAttempt('repeat', 'same')).toMatchObject({ allowed: false,
    reason: 'REPEATED_FAILURE_FINGERPRINT', budget: { repairCommits: 2 } });
  await store.ensureCase({ ...input, caseId: 'timeout', budget: { startedAt: at(0) } });
  expect(await other.recordRepairAttempt('timeout', 'a', at(2700000))).toMatchObject({ allowed: false,
    reason: 'REPAIR_TIMEOUT', budget: { repairCommits: 0 } });
  for (const id of ['repeat', 'timeout']) expect((await store.getCase(id))?.status).toBe('BLOCKED');
});

import { expect, it, vi, type TestContext } from 'vitest';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import {
  DeliveryOutbox,
  MysqlSealStore,
  MysqlWebhookInbox,
  RELAY_MIGRATIONS_DIR,
  ReconcileQueue,
  RelayStore,
  ScheduleFireStore,
  Seals,
  SessionWriterLeaseStore,
  type CaseWatch,
} from '../index.ts';

async function setup({ onTestFinished }: TestContext) {
  const db = await createTestDatabase([{ domain: 'relay', dir: RELAY_MIGRATIONS_DIR }]);
  onTestFinished(() => db.close());
  const sealBackend = new MysqlSealStore(db.client);
  return {
    db,
    relay: new RelayStore(db.client),
    outbox: new DeliveryOutbox(db.client),
    inbox: new MysqlWebhookInbox(db.client),
    reconciles: new ReconcileQueue(db.client),
    writerLeases: new SessionWriterLeaseStore(db.client),
    scheduleFires: new ScheduleFireStore(db.client),
    sealBackend,
    seals: new Seals(undefined, 'k'.repeat(40), { backend: sealBackend }),
  };
}

it('persists watches in indexed table and separates session_writer_epoch from wakeup generation', async ctx => {
  const { db, relay, writerLeases } = await setup(ctx);
  const c = await relay.ensureCase({
    permissionDomain: 'ops', originChannel: 'gitlab', originProjectId: '1', originTopic: 'issue/1',
    threadScope: 'timeline', speakerId: '10', audience: 'internal', internal: false, sessionId: 'sess-1',
  });
  const watch: CaseWatch = {
    watchId: 'w-1', kind: 'adapter', adapterId: 'gitlab.pipeline', binding: 'gitlab', projectId: 1,
    targetId: 'main', targetSha: 'a'.repeat(40), createdAt: '2026-12-19T00:00:00.000Z',
    timeoutAt: '2026-12-19T01:00:00.000Z',
  };
  await relay.registerWatch(c.caseId, watch);
  const rows = await db.client.query('SELECT status, target_id FROM watches WHERE case_id=?', [Buffer.from(c.caseId)]);
  expect(rows).toHaveLength(1);
  expect((await relay.findCasesByWatch({ kind: 'adapter', adapterId: 'gitlab.pipeline', sha: 'a'.repeat(40) }))).toHaveLength(1);
  expect(await relay.listOpenWatches()).toHaveLength(1);
  expect(await relay.cancelWatch(c.caseId, 'w-1', '2026-12-19T00:01:00.000Z')).toBe(true);
  expect((await db.client.query('SELECT status FROM watches WHERE watch_id=?', [Buffer.from('w-1')]))[0].status).toBe('CANCELED');
  await relay.registerWatch(c.caseId, { ...watch, watchId: 'w-exp', timeoutAt: '2026-12-19T00:02:00.000Z' });
  expect(await relay.expireOverdueWatches(60_000, '2026-12-19T00:02:30.000Z')).toBe(0);
  expect(await relay.expireOverdueWatches(60_000, '2026-12-19T00:03:00.000Z')).toBe(1);
  expect((await db.client.query('SELECT status FROM watches WHERE watch_id=?', [Buffer.from('w-exp')]))[0].status).toBe('EXPIRED');

  const l1 = await writerLeases.acquire('sess-1', 'pod-a', 30_000, '2026-12-19T00:00:00.000Z');
  expect(l1.sessionWriterEpoch).toBe(1);
  expect((await relay.getCase(c.caseId))?.sessionWriterEpoch).toBe(1);
  const renewed = await writerLeases.renew('sess-1', 'pod-a', 1, 60_000, '2026-12-19T00:00:10.000Z');
  expect(renewed.sessionWriterEpoch).toBe(1);
  await expect(writerLeases.acquire('sess-1', 'pod-b', 30_000, '2026-12-19T00:00:15.000Z')).rejects.toThrow('SESSION_WRITER_BUSY');
  await writerLeases.release('sess-1', 'pod-a', 1, '2026-12-19T00:00:16.000Z');
  const l2 = await writerLeases.acquire('sess-1', 'pod-b', 30_000, '2026-12-19T00:00:17.000Z');
  expect(l2.sessionWriterEpoch).toBe(2);
  expect((await relay.getCase(c.caseId))?.sessionWriterEpoch).toBe(2);
  expect(await writerLeases.verify('sess-1', 'pod-a', 1, '2026-12-19T00:00:18.000Z')).toBe(false);
  expect(await writerLeases.verify('sess-1', 'pod-b', 2, '2026-12-19T00:00:18.000Z')).toBe(true);
});

it('handles webhook inbox dedup/conflict/source, delivery outbox retries, reconcile queue, schedule fires, and SealBackend', async ctx => {
  const { inbox, outbox, reconciles, scheduleFires, sealBackend, seals } = await setup(ctx);
  const t0 = '2026-12-19T00:00:00.000Z';

  // Generic webhook inbox with source isolation and failure backoff
  expect((await inbox.submit('e'.repeat(64), { a: 1 }, t0, 'alerts')).status).toBe('accepted');
  expect((await inbox.submit('e'.repeat(64), { a: 1 }, t0, 'alerts')).status).toBe('duplicate');
  expect((await inbox.submit('e'.repeat(64), { a: 2 }, t0, 'alerts')).status).toBe('conflict');
  expect((await inbox.submit('e'.repeat(64), { a: 1 }, t0, 'other')).status).toBe('conflict');
  expect(await inbox.claimNext('pod-a', 5000, t0, 'other')).toBeUndefined();
  const claimedIn = await inbox.claimNext('pod-a', 5000, t0, 'alerts');
  expect(claimedIn?.eventKey).toBe('e'.repeat(64));
  expect(claimedIn?.source).toBe('alerts');
  await inbox.markFailed('e'.repeat(64), 'pod-a', 'TMP_ERR', 3, t0);
  const retryIn = await inbox.claimNext('pod-b', 5000, '2026-12-19T00:00:05.000Z', 'alerts');
  expect(retryIn?.attempts).toBe(2);
  await inbox.markDone('e'.repeat(64), 'pod-b', false, '2026-12-19T00:00:05.000Z');
  expect(await inbox.claimNext('pod-c', 5000, '2026-12-19T00:01:00.000Z')).toBeUndefined();

  // Delivery outbox (no lifetime-4 quota) + domain/channel isolation
  for (let i = 0; i < 6; i++) {
    const res = await outbox.enqueue({
      dedupKey: `cont:${i}`, permissionDomain: 'ops', channel: 'gitlab', destination: 'issue/1', kind: 'continuation',
      payload: { idx: i }, nowIso: t0,
    });
    expect(res.inserted).toBe(true);
  }
  const dup = await outbox.enqueue({
    dedupKey: 'cont:0', permissionDomain: 'ops', channel: 'gitlab', destination: 'issue/1', kind: 'continuation',
    payload: { idx: 0 }, nowIso: t0,
  });
  expect(dup.inserted).toBe(false);
  expect(await outbox.claimNext('pod-im', 5000, t0, { permissionDomain: 'ops', channels: ['im'] })).toBeUndefined();
  expect(await outbox.claimNext('pod-other', 5000, t0, { permissionDomain: 'other', channels: ['gitlab'] })).toBeUndefined();
  expect(await outbox.claimNext('pod-none', 5000, t0, { channels: [] })).toBeUndefined();
  const claimedOut = await outbox.claimNext('pod-a', 5000, t0, { permissionDomain: 'ops', channels: ['gitlab'] });
  expect(claimedOut).toMatchObject({ kind: 'continuation', permissionDomain: 'ops', channel: 'gitlab' });
  await outbox.markSent(claimedOut!.outboxId, 'pod-a', 'note-42', t0);

  // Reconcile queue + expireOverdue
  const eff = 'f'.repeat(64);
  expect((await reconciles.enqueue({ effectId: eff, changeId: 'D-ABCDEF01', mode: 'lookup', expiresAt: '2026-12-19T01:00:00.000Z', nowIso: t0 })).inserted).toBe(true);
  expect((await reconciles.enqueue({ effectId: eff, changeId: 'D-ABCDEF01', mode: 'auto', expiresAt: '2026-12-19T01:00:00.000Z', nowIso: t0 })).inserted).toBe(false);
  const job = await reconciles.claimNext('pod-a', 5000, t0);
  await reconciles.settle(job!.jobId, 'pod-a', 'confirmed', 'SETTLED', t0);
  await reconciles.enqueue({ effectId: 'd'.repeat(64), changeId: 'D-ABCDEF02', mode: 'auto', expiresAt: '2026-12-19T00:05:00.000Z', nowIso: t0 });
  expect(await reconciles.expireOverdue('2026-12-19T00:05:00.000Z')).toBe(1);

  // Schedule fires dedup across replicas, domain isolation, and cursor persistence
  const f1 = await scheduleFires.claimFire({ permissionDomain: 'ops', channel: 'gitlab', projectId: 'svc', scheduleId: 'nightly', scheduledFor: t0, owner: 'pod-a', nowIso: t0 });
  const f2 = await scheduleFires.claimFire({ permissionDomain: 'ops', channel: 'gitlab', projectId: 'svc', scheduleId: 'nightly', scheduledFor: t0, owner: 'pod-b', nowIso: t0 });
  const fOtherDomain = await scheduleFires.claimFire({ permissionDomain: 'other', channel: 'gitlab', projectId: 'svc', scheduleId: 'nightly', scheduledFor: t0, owner: 'pod-b', nowIso: t0 });
  expect(f1.claimed).toBe(true);
  expect(f2.claimed).toBe(false);
  expect(fOtherDomain.claimed).toBe(true);
  await scheduleFires.markDispatched(f1.fireKey, 'pod-a', undefined, t0);
  expect(await scheduleFires.getCursor('sched:ops', { permissionDomain: 'ops', channel: 'gitlab' })).toBeUndefined();
  await scheduleFires.setCursor('sched:ops', t0, { permissionDomain: 'ops', channel: 'gitlab' }, t0);
  expect(await scheduleFires.getCursor('sched:ops', { permissionDomain: 'ops', channel: 'gitlab' })).toBe(t0);
  await expect(scheduleFires.getCursor('sched:ops', { permissionDomain: 'other', channel: 'gitlab' })).rejects.toThrow('CURSOR_SCOPE_MISMATCH');

  // Seals backed by MysqlSealStore (SealBackend) + monotonic fence + list + lock + delivery/cursor seals
  await seals.putAsync('D-ABCDEF01.change', { ok: true });
  expect(await seals.getAsync<{ ok: boolean }>('D-ABCDEF01.change')).toEqual({ ok: true });
  expect(await seals.hasAsync('D-ABCDEF01.stale')).toBe(false);
  const turnRef = 'b'.repeat(64);
  await seals.putAsync(turnRef + '.rejected', { speaker: 7 });
  await seals.putAsync(turnRef + '.source', { noteId: 12 });
  await seals.putAsync(turnRef + '.notice', { sent: true });
  await seals.putReplaceAsync(turnRef + '.route', { state: 'pending' });
  await seals.putReplaceAsync(turnRef + '.route', { state: 'bound', iid: 42 });
  expect(await seals.getAsync(turnRef + '.route')).toEqual({ state: 'bound', iid: 42 });
  await expect(seals.putReplaceAsync('D-ABCDEF01.change', { bad: true })).rejects.toThrow('BAD_REFERENCE');
  expect(await sealBackend.list('D-ABCDEF01')).toEqual(['D-ABCDEF01.change']);
  await seals.advanceAsync('a'.repeat(64), 1);
  await expect(seals.advanceAsync('a'.repeat(64), 1)).rejects.toThrow('STALE_FENCE');
  await seals.advanceAsync('a'.repeat(64), 2);
  const locked = await seals.voting('D-ABCDEF01', async () => {
    expect(await sealBackend.list('lock:')).toEqual([]);
    return seals.appendVoteAsync('D-ABCDEF01', { approver: 'u:1', source: 'note:1', authorizedAt: 1 });
  });
  expect(locked).toHaveLength(1);
});

it('scopes reconcile claims and expirations by both permission domain and owning channel', async ctx => {
  const { reconciles } = await setup(ctx);
  const nowIso = '2026-12-19T00:00:00.000Z', expiresAt = '2026-12-19T00:01:00.000Z';
  const job = { changeId: 'D-00000001', effectId: 'a'.repeat(64), mode: 'lookup' as const, nowIso, expiresAt,
    permissionDomain: 'ops', channel: 'im' };
  expect((await reconciles.enqueue(job)).job).toMatchObject({ channel: 'im', permissionDomain: 'ops' });
  await expect(reconciles.enqueue({ ...job, channel: 'gitlab' })).rejects.toThrow('RECONCILE_BINDING_MISMATCH');
  const scope = { permissionDomain: 'ops', channels: ['im'] };
  for (const filter of [{ ...scope, channels: ['gitlab'] }, { ...scope, permissionDomain: 'other' }, { channels: [] }]) {
    expect(await reconciles.claimNext('other', 1000, nowIso, filter)).toBeUndefined();
    expect(await reconciles.expireOverdue(expiresAt, 64, filter)).toBe(0);
  }
  expect(await reconciles.claimNext('worker', 1000, nowIso, scope)).toMatchObject({ channel: 'im', permissionDomain: 'ops' });
  expect(await reconciles.expireOverdue(expiresAt, 64, scope)).toBe(1);
});

it('sets and renews the seal lease from MySQL UTC despite a skewed worker clock', async ctx => {
  const { db, sealBackend } = await setup(ctx);
  const readLock = async () => (await db.client.query(
    "SELECT body_blob, version, mac FROM control_seals WHERE seal_id LIKE 'lock:%'"))[0];
  const now = Date.now;
  const skew = vi.spyOn(Date, 'now').mockImplementation(() => now() + 86400_000);
  const timer = vi.spyOn(globalThis, 'setInterval');
  try {
    await sealBackend.withLock('test', async () => {
      const first = await readLock();
      const expiry = (row: typeof first) => JSON.parse(String(row.body_blob)).expiresAtMs as number;
      const remaining = expiry(first) - Date.parse(await db.client.utcNow());
      expect(remaining).toBeGreaterThan(20_000);
      expect(remaining).toBeLessThanOrEqual(30_000);
      const heartbeat = timer.mock.calls.find(([, period]) => period === 10_000)![0];
      await db.client.query('SELECT SLEEP(0.01)');
      heartbeat();
      await vi.waitFor(async () => {
        const next = await readLock();
        expect(Number(next.version)).toBeGreaterThan(Number(first.version));
        expect(next.mac).toEqual(first.mac);
        expect(expiry(next)).toBeGreaterThan(expiry(first));
      }, { timeout: 5000 });
    });
    expect(await readLock()).toBeUndefined();
  } finally {
    timer.mockRestore();
    skew.mockRestore();
  }
});

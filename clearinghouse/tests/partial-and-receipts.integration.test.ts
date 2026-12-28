import { expect, it } from 'vitest';
import { grant, resourceScope, setup } from './fixture.js';

it.concurrent.for(['CONFIRMED','CLOSED_WITH_REMAINDER'] as const)('PARTIAL → %s charges all units exactly once', async (outcome, ctx) => {
  const { ledger, other, reserve, prepare, send, settle } = await setup(ctx);
  const a = await send(3);
  await ledger.releaseReservation(a.reservationId);
  await expect(settle(a.attemptId, 'CLOSED_WITH_REMAINDER', 1, 3)).rejects.toThrow('INVALID_TRANSITION');
  const first = await settle(a.attemptId, 'PARTIAL', 1, 3);
  expect(await other.latestReceipt(a.attemptId)).toEqual(first);
  expect(await ledger.getReservation(a.reservationId)).toMatchObject({ reserved: 2, consumed: 1, released: 0 });
  await expect(reserve()).rejects.toThrow('PENDING_RECONCILE');
  await expect(settle(a.attemptId, 'PROVEN_NO_EFFECT', 0, 3)).rejects.toThrow();
  const before = await ledger.buildAggregateReceipt(resourceScope);
  expect(before).toMatchObject({ confirmed: 1, pending: 1, settled: false, exceptions: [{ kind: 'PARTIAL' }] });
  const n = outcome === 'CONFIRMED' ? 3 : 1;
  const last = await settle(a.attemptId, outcome, n, 3);
  expect(await other.latestReceipt(a.attemptId)).toEqual(last);
  await expect(settle(a.attemptId, outcome, n, 3)).rejects.toThrow('INVALID_TRANSITION');
  expect(await ledger.getReservation(a.reservationId)).toMatchObject({ reserved: 0, consumed: 3, released: 0 });
  await expect(prepare(await reserve())).rejects.toThrow('DUPLICATE_EFFECT');
  expect(await ledger.exportSignedCheckpoint()).toMatchObject({ previousCheckpointDigest: before.checkpointDigest });
  expect(await other.buildAggregateReceipt(resourceScope)).toMatchObject({ confirmed: n, pending: 0, settled: true });
});

it.concurrent('retains uncertainty until proven absent, then permits the same stable key', async ctx => {
  const { ledger, other, send, settle } = await setup(ctx);
  const a = await send();
  await ledger.releaseReservation(a.reservationId);
  await expect(ledger.markAborted(a.attemptId, 'timeout')).rejects.toThrow('INVALID_TRANSITION');
  await expect(settle(a.attemptId, 'PROVEN_NO_EFFECT', 1)).rejects.toThrow('INVALID_TRANSITION');
  expect((await ledger.getReservation(a.reservationId)).reserved).toBe(1);
  expect((await other.listPendingAttempts(resourceScope))[0].state).toBe('MAY_HAVE_APPLIED');
  await settle(a.attemptId, 'PROVEN_NO_EFFECT', 0);
  expect((await ledger.getReservation(a.reservationId)).released).toBe(1);
  await settle((await send()).attemptId);
  expect(await ledger.listReceipts(resourceScope)).toHaveLength(2);
});

it.concurrent('signs the aggregate, redacts skipped targets and scopes the history', async ctx => {
  const { ledger, other } = await setup(ctx);
  await ledger.recordException({ ...grant, attemptId: 'id', effectId: 'k', targetDigest: 'secret',
    kind: 'SKIPPED', reasonCode: 'DRIFT', detail: 'changed' });
  expect(await ledger.listExceptions('other')).toEqual([]);
  const receipt = await other.buildAggregateReceipt(resourceScope);
  expect(JSON.stringify(receipt)).not.toContain('secret');
  expect(receipt).toMatchObject({ settled: true, expected: 4, signature: expect.stringMatching(/^[a-f0-9]{64}$/),
    exceptions: [{ targetRef: expect.stringMatching(/^R-/), attemptId: 'id', effectId: 'k', reasonCode: 'DRIFT' }] });
});

it.concurrent('fails closed through an outage including reads and settlement', async ctx => {
  const { ledger, reserve, send, settle } = await setup(ctx);
  const a = await send();
  ledger.setAvailable(false);
  for (const action of [() => reserve(), () => settle(a.attemptId), () => ledger.issueGrant(grant),
    () => ledger.listReceipts(), () => ledger.getGrant('g'), () => ledger.exportSignedCheckpoint()])
    await expect(action()).rejects.toThrow('CLEARINGHOUSE_UNAVAILABLE');
  ledger.setAvailable(true);
  expect(await ledger.hasPendingReconcile(resourceScope)).toBe(true);
});

it.concurrent('recovers a crash gap as an itemized uncertainty exactly once before reconciliation', async ctx => {
  const { ledger, other, send } = await setup(ctx);
  const a = await send();
  await ledger.close();
  for (let i = 0; i < 2; i++) {
    expect(await other.buildAggregateReceipt(resourceScope)).toMatchObject({
      pending: 1, settled: false, confirmed: 0,
      exceptions: [{ attemptId: a.attemptId, kind: 'UNCERTAIN', reasonCode: 'EVIDENCE_PENDING' }],
    });
  }
  expect((await other.getReservation(a.reservationId)).reserved).toBe(1);
});

it.concurrent('admits only one active attempt per effect across independent scopes', async ctx => {
  const { ledger, other } = await setup(ctx);
  await ledger.issueGrant({ ...grant, grantId: 'other', resourceScope: 'x' });
  const results = await Promise.allSettled([ledger, other].map((store, i) =>
    store.reserveAndAcquireEpoch({ reservationId: String(i), resourceScope: i ? 'x' : resourceScope, grantId: i ? 'other' : 'g',
      requestedBudget: 1 }, { attemptId: String(i), effectId: 'shared', targetDigest: 'x' })));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(r => r.status === 'rejected')?.reason.message).toBe('DUPLICATE_EFFECT');
  expect(await other.activeAttempt('shared')).toMatchObject({ state: 'PREPARED', fencingEpoch: 1 });
});

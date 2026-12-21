import { expect, it } from 'vitest';
import { grant, resourceScope, setup } from './fixture.js';

it.for(['CONFIRMED','CLOSED_WITH_REMAINDER'] as const)('PARTIAL → %s charges all units exactly once', async (outcome, ctx) => {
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

it('retains uncertainty until proven absent, then permits the same stable key', async ctx => {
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

it('signs the aggregate, redacts skipped targets and scopes the history', async ctx => {
  const { ledger, other } = await setup(ctx);
  await ledger.recordException({ ...grant, attemptId: 'id', effectId: 'k', targetDigest: 'secret',
    kind: 'SKIPPED', reasonCode: 'DRIFT', detail: 'changed' });
  expect(await ledger.listExceptions('other')).toEqual([]);
  const receipt = await other.buildAggregateReceipt(resourceScope);
  expect(JSON.stringify(receipt)).not.toContain('secret');
  expect(receipt).toMatchObject({ settled: true, expected: 4, signature: expect.stringMatching(/^[a-f0-9]{64}$/),
    exceptions: [{ targetRef: expect.stringMatching(/^R-/), attemptId: 'id', effectId: 'k', reasonCode: 'DRIFT' }] });
});

it('fails closed through an outage including reads and settlement', async ctx => {
  const { ledger, reserve, send, settle } = await setup(ctx);
  const a = await send();
  ledger.setAvailable(false);
  for (const action of [() => reserve(), () => settle(a.attemptId), () => ledger.issueGrant(grant),
    () => ledger.listReceipts(), () => ledger.getGrant('g'), () => ledger.exportSignedCheckpoint()])
    await expect(action()).rejects.toThrow('CLEARINGHOUSE_UNAVAILABLE');
  ledger.setAvailable(true);
  expect(await ledger.hasPendingReconcile(resourceScope)).toBe(true);
});

it('recovers a crash gap as an itemized uncertainty exactly once before reconciliation', async ctx => {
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

it('checks the exact step and waits for confirmation within a single-use grant', async ctx => {
  const { ledger, reserve, settle } = await setup(ctx);
  const steps = [{ stepOrdinal: 0, effectId: 'first', targetDigest: 'x' },
    { stepOrdinal: 1, effectId: 'second', targetDigest: 'y', dependsOnStepOrdinal: 0 }];
  const composite = { ...grant, grantId: 'combined', singleUse: true, steps };
  for (const invalid of [[], [steps[1]], [steps[0], { ...steps[1], dependsOnStepOrdinal: 1 }]])
    await expect(ledger.issueGrant({ ...composite, steps: invalid })).rejects.toThrow('INVALID_GRANT_STEPS');
  await ledger.issueGrant(composite);
  expect((await ledger.getGrant('combined')).steps).toEqual(steps);
  const r = await reserve(2, ledger, 'combined');
  const [a, b] = steps.map(step => ({ ...step, ...r, attemptId: step.effectId }));
  await expect(ledger.prepareAttempt({ ...a, stepOrdinal: undefined })).rejects.toThrow('STEP_MISMATCH');
  await expect(ledger.prepareAttempt({ ...a, targetDigest: 'wrong' })).rejects.toThrow('STEP_MISMATCH');
  await expect(ledger.prepareAttempt({ ...a, effectId: 'wrong' })).rejects.toThrow('STEP_MISMATCH');
  await ledger.prepareAttempt(a);
  await ledger.markMayHaveApplied(a.attemptId, r.fencingEpoch, r);
  await expect(ledger.prepareAttempt(b)).rejects.toThrow('STEP_DEPENDENCY_UNMET');
  await settle(a.attemptId);
  await ledger.prepareAttempt(b);
  expect(await ledger.getAttempt(b.attemptId)).toMatchObject({ stepOrdinal: 1, state: 'PREPARED' });
});

it('serializes intersecting resources across scopes and frees them on settlement', async ctx => {
  const { ledger, other, reserve, settle } = await setup(ctx);
  await ledger.issueGrant({ ...grant, grantId: 'different', resourceScope: 'different' });
  const r = await reserve(2);
  const a = { ...r, attemptId: 'a', effectId: 'a', targetDigest: 'a', resourceKeys: ['asset:b', 'asset:a', 'asset:b'] };
  const attempt = { attemptId: 'b', effectId: 'b', targetDigest: 'b', resourceKeys: ['asset:b', 'asset:c'] };
  const binding = { reservationId: 'other', grantId: 'different', resourceScope: 'different', requestedBudget: 1 };
  for (const resourceKeys of [[' '], Array.from({ length: 65 }, (_, i) => String(i))])
    await expect(ledger.prepareAttempt({ ...a, resourceKeys })).rejects.toThrow('INVALID_RESOURCE_KEYS');
  await expect(ledger.prepareAttempts([a, { ...r, ...attempt }])).rejects.toThrow('RESOURCE_KEY_BUSY');
  await ledger.prepareAttempt(a);
  expect((await other.getAttempt('a'))?.resourceKeys).toEqual(['asset:a', 'asset:b']);
  await expect(other.reserveAndAcquireEpoch(binding, attempt)).rejects.toThrow('RESOURCE_KEY_BUSY');
  await ledger.prepareAttempt({ ...a, attemptId: 'd', effectId: 'd', resourceKeys: ['asset:c', 'asset:d'] });
  await ledger.releasePreparedAttempts(['d'], r);
  await ledger.markMayHaveApplied('a', r.fencingEpoch);
  await expect(other.reserveAndAcquireEpoch(binding, attempt)).rejects.toThrow('RESOURCE_KEY_BUSY');
  await settle('a');
  expect(await other.reserveAndAcquireEpoch(binding, attempt)).toBe(1);
});

it('admits only one simultaneous holder of a previously unseen key', async ctx => {
  const { ledger, other } = await setup(ctx);
  await ledger.issueGrant({ ...grant, grantId: 'other', resourceScope: 'x' });
  const results = await Promise.allSettled([ledger, other].map((store, i) =>
    store.reserveAndAcquireEpoch({ reservationId: String(i), resourceScope: i ? 'x' : 's', grantId: i ? 'other' : 'g',
      requestedBudget: 1 }, { attemptId: String(i), effectId: String(i), targetDigest: 'x', resourceKeys: ['shared'] })));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find(r => r.status === 'rejected')?.reason.message).toBe('RESOURCE_KEY_BUSY');
});

it('distinguishes duplicate business effects from conflicting intents until absence is proven', async ctx => {
  const { ledger, other, reserve, settle } = await setup(ctx);
  const r = await reserve(2);
  const a = { ...r, attemptId: 'a', effectId: 'one', targetDigest: 't', businessKey: 'shared', intentDigest: 'one' };
  const b = { ...a, attemptId: 'b', effectId: 'two' };
  await ledger.prepareAttempt(a);
  expect(await other.getAttempt('a')).toMatchObject(a);
  await expect(other.prepareAttempt(b)).rejects.toThrow('DUPLICATE_EFFECT');
  await expect(other.prepareAttempt({ ...b, intentDigest: 'two' })).rejects.toThrow('BUSINESS_KEY_CONFLICT');
  await ledger.markMayHaveApplied('a', r.fencingEpoch);
  await settle('a', 'PROVEN_NO_EFFECT', 0);
  await other.prepareAttempt(b);
  expect((await ledger.getAttempt('b'))?.businessKey).toBe('shared');
});

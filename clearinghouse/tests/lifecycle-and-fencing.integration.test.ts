import { expect, it } from 'vitest';
import { EffectClearinghouse } from '../src/index.js';
import { grant, resourceScope, setup } from './fixture.js';

it.concurrent('persists the dispatch instant and signs the settlement evidence', async ctx => {
  const { ledger, other, reserve, prepare } = await setup(ctx);
  const r = await reserve();
  const attemptId = await prepare(r);
  expect((await other.getAttempt(attemptId))?.dispatchedAt).toBeUndefined();
  await ledger.markMayHaveApplied(attemptId, r.fencingEpoch, r);
  const dispatchedAt = (await other.getAttempt(attemptId))!.dispatchedAt!;
  expect(new Date(dispatchedAt).toISOString()).toBe(dispatchedAt);
  const receipt = await ledger.settleAttempt({ attemptId, outcome: 'CONFIRMED', appliedCount: 1, totalCount: 1,
    evidenceDigest: 'proof', evidenceSummary: 'observed' }, undefined, r);
  expect(await other.latestReceipt(attemptId)).toEqual(receipt);
  expect(await other.getAttempt(attemptId)).toMatchObject({ state: 'CONFIRMED', dispatchedAt });
});

it.concurrent('uses seven InnoDB tables and requires an explicit signing key', async ctx => {
  const { db } = await setup(ctx);
  const tables = await db.client.query(`SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name <> 'detent_schema_migrations'`);
  expect(tables.map(t => t.name).sort()).toEqual(['budget_reservations', 'checkpoints', 'effect_attempts',
    'grants', 'item_exceptions', 'ledger_heads', 'receipts']);
  for (const table of tables) expect(table.engine).toBe('InnoDB');
  // @ts-expect-error Verify runtime rejection for JavaScript callers too.
  expect(() => new EffectClearinghouse(db.client)).toThrow('INVALID_KEY');
  expect(() => new EffectClearinghouse(db.client, Buffer.alloc(31))).toThrow('INVALID_KEY');
});

it.concurrent('shares cumulative consumed + reserved across independent grants and connections', async ctx => {
  const { ledger, other, reserve, prepare, send, settle } = await setup(ctx);
  await other.issueGrant({ ...grant, grantId: 'second', issueRef: '#2' });
  await settle((await send(2)).attemptId, 'CONFIRMED', 2, 2);
  await reserve(1, other, 'second');
  await expect(reserve(2)).rejects.toThrow('BUDGET_EXCEEDED');
  const last = await reserve();
  await expect(reserve(1, other, 'second')).rejects.toThrow('BUDGET_EXCEEDED');
  await expect(prepare(last)).rejects.toThrow('DUPLICATE_EFFECT');
  expect(await ledger.getReservation(last.reservationId)).toMatchObject({ free: 1, consumed: 0 });
});

it.concurrent('fences at both boundaries, releases unspent units and blocks a revoked sender', async ctx => {
  const { ledger, other, reserve, prepare, settle } = await setup(ctx);
  const stale = await reserve(2);
  const old = await prepare(stale);
  const fresh = await reserve(1, other);
  expect(fresh.fencingEpoch).toBeGreaterThan(stale.fencingEpoch);
  await expect(prepare(stale)).rejects.toThrow('STALE_FENCING_EPOCH');
  await expect(ledger.markMayHaveApplied(old, stale.fencingEpoch)).rejects.toThrow('STALE_FENCING_EPOCH');
  await expect(prepare(fresh)).rejects.toThrow('DUPLICATE_EFFECT');
  await ledger.markAborted(old, 'stale');
  await ledger.releaseReservation(stale.reservationId);
  expect(await ledger.getReservation(stale.reservationId)).toMatchObject({ state: 'RELEASED', released: 2, reserved: 0 });
  const attempt = await prepare(fresh);
  await expect(settle(attempt)).rejects.toThrow('INVALID_TRANSITION');
  await other.revokeGrant('g');
  await expect(ledger.markMayHaveApplied(attempt, fresh.fencingEpoch)).rejects.toThrow('GRANT_REVOKED');
  await expect(reserve()).rejects.toThrow('GRANT_REVOKED');
});

it.concurrent('refuses invalid budgets, expiry and inconsistent bindings', async ctx => {
  const { ledger, reserve, prepare } = await setup(ctx);
  const r = { resourceScope, grantId: 'g', requestedBudget: 1, reservationId: 'r' };
  await expect(ledger.reserveAndAcquireEpoch({ ...r, resourceScope: 'x' })).rejects.toThrow('SCOPE_MISMATCH');
  await expect(ledger.reserveAndAcquireEpoch({ ...r, nowIso: grant.expiresAt })).rejects.toThrow('GRANT_EXPIRED');
  for (const n of [-1, 0, 1.1, NaN, Infinity, 5]) await expect(reserve(n)).rejects.toThrow('BUDGET_EXCEEDED');
  const reserved = await reserve();
  await expect(prepare({ ...reserved, grantId: 'x' })).rejects.toThrow('BINDING_MISMATCH');
  await expect(prepare(reserved, 2)).rejects.toThrow('INVALID_ALLOCATION');
  await ledger.releaseReservation(reserved.reservationId);
  await expect(prepare(reserved)).rejects.toThrow('INVALID_ALLOCATION');
});

it.concurrent('rolled-back receipt sequence allocation leaves zero gaps for the next committed receipt', async ctx => {
  const { ledger, other, send, settle } = await setup(ctx);
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  const { attemptId } = await send();
  await expect(ledger.settleAttempt({ attemptId, outcome: 'CONFIRMED', appliedCount: 1, totalCount: 1,
    evidenceDigest: 'proof', evidenceSummary: 'observed' },
  { kind: 'RECONCILED_CONFIRMED', reasonCode: 'invalid!', detail: 'invalid' })).rejects.toThrow('INVALID_EXCEPTION');
  expect((await other.getAttempt(attemptId))?.state).toBe('MAY_HAVE_APPLIED');
  expect(await other.listReceipts()).toHaveLength(1);
  expect((await settle(attemptId)).seq).toBe(2);
  expect((await other.listReceipts()).map(r => r.seq)).toEqual([1, 2]);
});

it.concurrent('prepares atomically, enforces the window and returns only still-prepared units once', async ctx => {
  const { ledger, reserve } = await setup(ctx);
  const binding = await reserve(4);
  const inputs = [1, 2, 1].map((totalCount, i) => ({ ...binding, totalCount, effectId: 'e' + i,
    targetDigest: 't' + i, attemptId: 'a' + i }));
  await expect(ledger.prepareAttempts([])).rejects.toThrow('INVALID_WINDOW');
  await expect(ledger.prepareAttempts(Array(17).fill(inputs[0]))).rejects.toThrow('INVALID_WINDOW');
  await expect(ledger.prepareAttempts([inputs[0], { ...inputs[1], grantId: 'other' }])).rejects.toThrow('BINDING_MISMATCH');
  await expect(ledger.prepareAttempts([inputs[0], inputs[0]])).rejects.toThrow('DUPLICATE_EFFECT');
  await expect(ledger.prepareAttempts([...inputs, inputs[0]])).rejects.toThrow('INVALID_ALLOCATION');
  expect(await ledger.getReservation(binding.reservationId)).toMatchObject({ free: 4 });
  expect(await ledger.getAttempt('a0')).toBeUndefined();
  await ledger.prepareAttempts(inputs);
  await ledger.markMayHaveApplied('a0', binding.fencingEpoch, binding);
  await expect(ledger.releasePreparedAttempts(['a1'], { ...binding, grantId: 'wrong' })).rejects.toThrow('BINDING_MISMATCH');
  for (let i = 0; i < 2; i++) await ledger.releasePreparedAttempts(['a0', 'a1', 'a1'], binding);
  expect(await ledger.getAttempt('a0')).toMatchObject({ state: 'MAY_HAVE_APPLIED' });
  expect(await ledger.getAttempt('a1')).toMatchObject({ state: 'ABORTED' });
  expect(await ledger.getAttempt('a2')).toMatchObject({ state: 'PREPARED' });
  expect(await ledger.getReservation(binding.reservationId)).toMatchObject({ free: 2, reserved: 4 });
  expect(await ledger.listExceptions()).toEqual([]);
});

it.concurrent('spends a single-use grant even when the attempt aborts before dispatch', async ctx => {
  const { ledger, other, reserve } = await setup(ctx);
  await ledger.issueGrant({ ...grant, grantId: 'once', singleUse: true });
  await ledger.reserveAndAcquireEpoch({ grantId: 'once', resourceScope, requestedBudget: 1, reservationId: 'r' },
    { attemptId: 'a', targetDigest: 'target', effectId: 'effect' });
  await ledger.markAborted('a', 'drift');
  await expect(reserve(1, other, 'once')).rejects.toThrow('GRANT_SPENT');
  expect(await other.getReservation('r')).toMatchObject({ released: 1, reserved: 0 });
});

it.concurrent('consumes an approval note globally even after revocation', async ctx => {
  const { ledger, other } = await setup(ctx);
  const input = { ...grant, grantId: 'with-note', approvalNoteRef: 'project/1/note/42' };
  await ledger.issueGrant(input);
  expect(await other.getGrant(input.grantId)).toMatchObject({ ...input, expiresAt: new Date(input.expiresAt).toISOString() });
  await ledger.revokeGrant(input.grantId);
  await expect(other.issueGrant({ ...input, resourceScope: 'another', grantId: 'again' }))
    .rejects.toThrow('DUPLICATE_APPROVAL_NOTE');
});

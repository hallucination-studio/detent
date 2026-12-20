import { createHash } from 'node:crypto';
import { expect, it, type TestContext } from 'vitest';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { CLEARINGHOUSE_MIGRATIONS_DIR, EffectClearinghouse, type Outcome } from '../src/index.js';

const resourceScope = 's';
const grant = {
  grantId: 'g', resourceScope, issueRef: '#1', changeDigest: 'a', authorizedTargetsDigest: 'b',
  grantedBudget: 4, expiresAt: '2099-01-01T00:00:00Z', approverId: 'actor',
};
const key = Buffer.alloc(32, 1);
async function setup({ onTestFinished }: TestContext, isolated = false) {
  let id = 0;
  const db = await createTestDatabase([{ domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR }], { isolated });
  const ledger = new EffectClearinghouse(db.client, key);
  const other = new EffectClearinghouse(db.createClient(), key, { ownsClient: true });
  onTestFinished(async () => {
    try {
      await ledger.close();
      await other.close();
    } finally { await db.close(); }
  });
  await ledger.issueGrant(grant);

  async function reserve(requestedBudget = 1, via = ledger, grantId = 'g') {
    const r = { reservationId: String(++id), resourceScope, grantId };
    const fencingEpoch = await via.reserveAndAcquireEpoch({ ...r, requestedBudget });
    return { ...r, fencingEpoch };
  }

  async function prepare(r: Awaited<ReturnType<typeof reserve>>, totalCount = 1) {
    const attemptId = String(++id);
    await ledger.prepareAttempt({ ...r, effectId: 'stable', targetDigest: 'private', attemptId, totalCount });
    return attemptId;
  }

  async function send(n = 1) {
    const r = await reserve(n);
    const attemptId = await prepare(r, n);
    await ledger.markMayHaveApplied(attemptId, r.fencingEpoch);
    return { ...r, attemptId };
  }

  function settle(attemptId: string, outcome: Outcome = 'CONFIRMED', appliedCount = 1, totalCount = 1) {
    return ledger.settleAttempt({ attemptId, outcome, appliedCount, totalCount,
      evidenceDigest: 'proof', evidenceSummary: 'observed' });
  }

  return { db, ledger, other, reserve, prepare, send, settle };
}

it('persists the dispatch instant and confirmed output atomically, signing only the digest', async ctx => {
  const { ledger, other, reserve, prepare } = await setup(ctx);
  const r = await reserve();
  const attemptId = await prepare(r);
  expect((await other.getAttempt(attemptId))?.dispatchedAt).toBeUndefined();
  await ledger.markMayHaveApplied(attemptId, r.fencingEpoch, r);
  const dispatchedAt = (await other.getAttempt(attemptId))!.dispatchedAt!;
  expect(new Date(dispatchedAt).toISOString()).toBe(dispatchedAt);
  const verifiedOutput = { value: 'x'.repeat(9000) }, outputDigest = 'b'.repeat(64);
  const input = { attemptId, outcome: 'CONFIRMED' as const, appliedCount: 1, totalCount: 1,
    evidenceDigest: 'proof', evidenceSummary: 'observed', verifiedOutput, outputDigest };
  for (const invalid of [{ outputDigest: undefined }, { verifiedOutput: undefined }, { outputDigest: 'bad' },
    { outcome: 'PROVEN_NO_EFFECT' as const, appliedCount: 0 }])
    await expect(ledger.settleAttempt({ ...input, ...invalid })).rejects.toThrow('INVALID_SETTLEMENT');
  expect((await other.getAttempt(attemptId))?.verifiedOutput).toBeUndefined();
  const receipt = await ledger.settleAttempt(input, undefined, r);
  expect(receipt.outputDigest).toBe(outputDigest);
  expect(receipt).not.toHaveProperty('verifiedOutput');
  expect(await other.latestReceipt(attemptId)).toEqual(receipt);
  expect(await other.getAttempt(attemptId)).toMatchObject({ state: 'CONFIRMED', dispatchedAt, verifiedOutput, outputDigest });
});

it('uses seven InnoDB tables and requires an explicit signing key', async ctx => {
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

it('shares cumulative consumed + reserved across independent grants and connections', async ctx => {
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

it('fences at both boundaries, releases unspent units and blocks a revoked sender', async ctx => {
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

it('refuses invalid budgets, expiry and inconsistent bindings', async ctx => {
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

it.concurrent.for(['receipts', 'item_exceptions', 'checkpoints'])('detects tampering in %s', async (table, ctx) => {
  const { db, ledger, other, send, settle } = await setup(ctx, true);
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  await ledger.exportSignedCheckpoint();
  await ledger.exportSignedCheckpoint();
  const [row] = await db.client.query<{ body: Buffer }>(`SELECT body FROM ${table} WHERE seq=1`);
  const forged = { ...JSON.parse(row.body.toString()), signature: 'forged' };
  await db.client.execute(`UPDATE ${table} SET body=? WHERE seq=1`, [Buffer.from(JSON.stringify(forged))]);
  if (table === 'receipts') await expect(other.latestReceipt(forged.attemptId)).rejects.toThrow('AUDIT_TAMPERED');
  await expect(other.exportSignedCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
});

it.concurrent.for(['receipts', 'item_exceptions', 'checkpoints'])('detects deletion from %s on aggregate reuse', async (table, ctx) => {
  const { db, ledger, send, settle } = await setup(ctx, true);
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  await ledger.exportSignedCheckpoint();
  await db.client.execute(`DELETE FROM ${table}`);
  await expect(ledger.buildAggregateReceipt(resourceScope)).rejects.toThrow('AUDIT_TAMPERED');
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

it.concurrent('rejects a validly signed receipt replayed at a different position', async ctx => {
  const { db, ledger, send, settle } = await setup(ctx, true);
  const receipt = await settle((await send()).attemptId);
  await db.client.execute('INSERT INTO receipts(seq,attempt_id,key_id,body) SELECT 2,attempt_id,key_id,body FROM receipts');
  await expect(ledger.latestReceipt(receipt.attemptId)).rejects.toThrow('AUDIT_TAMPERED');
  await expect(ledger.listReceipts()).rejects.toThrow('AUDIT_TAMPERED');
});

it('O(1) checkpoints stay <= 1024 bytes and repeated buildAggregateReceipt writes zero extra checkpoints when unchanged', async ctx => {
  const { db, ledger, other, send, settle } = await setup(ctx);
  const initial = await ledger.buildAggregateReceipt(resourceScope);
  for (let i = 0; i < 12; i++) await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  const changed = await ledger.buildAggregateReceipt(resourceScope);
  expect(changed.sequence).toBe(initial.sequence + 1);
  expect(changed.signedReceipts.count).toBe(12);
  expect(changed.exceptions).toHaveLength(12);
  for (const reader of [other, ledger, other]) expect(await reader.buildAggregateReceipt(resourceScope)).toEqual(changed);
  const rows = await db.client.query<{ body: Buffer }>('SELECT body FROM checkpoints');
  expect(rows).toHaveLength(2);
  for (const { body } of rows) expect(body.length).toBeLessThanOrEqual(1024);
  const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');
  async function chain(table: 'receipts' | 'item_exceptions') {
    const facts = await db.client.query<{ seq: string; body: Buffer }>(`SELECT seq,body FROM ${table} ORDER BY seq`);
    return facts.reduce((prev, row) => sha([prev, row.seq, sha(row.body)].join(':')), sha('detent-chain-v2'));
  }
  expect(await ledger.exportSignedCheckpoint()).toMatchObject({ sequence: 3, receiptCount: 12, exceptionCount: 12,
    previousCheckpointDigest: changed.checkpointDigest, receiptChainDigest: await chain('receipts'),
    exceptionChainDigest: await chain('item_exceptions') });
});

it('50 concurrent grants/reservations against one authorized target set never exceed the budget ceiling', async ctx => {
  const { db, reserve } = await setup(ctx, true);
  const stores = [1, 2].map(() => new EffectClearinghouse(db.createClient({ connectionLimit: 6, queueLimit: 50 }), key));
  const results = await Promise.allSettled(Array.from({ length: 50 }, async (_, i) => {
    const store = stores[i % 2];
    const grantId = 'grant-' + i;
    await store.issueGrant({ ...grant, grantId });
    return reserve(1, store, grantId);
  }));
  const epochs = [];
  for (const result of results) {
    if (result.status === 'fulfilled') epochs.push(result.value.fencingEpoch);
    else expect(result.reason).toMatchObject({ message: 'BUDGET_EXCEEDED' });
  }
  expect(epochs.sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
  const [row] = await db.client.query('SELECT SUM(requested_budget - released) AS used FROM budget_reservations');
  expect(Number(row.used)).toBe(grant.grantedBudget);
});

it('rolled-back receipt sequence allocation leaves zero gaps for the next committed receipt', async ctx => {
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

it('prepares atomically, enforces the window and returns only still-prepared units once', async ctx => {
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

it('advances policy by compare-and-swap and binds new grants to the current epoch', async ctx => {
  const { ledger, other } = await setup(ctx);
  const first = '1'.repeat(64), second = '2'.repeat(64);
  expect(await ledger.currentPolicyEpoch()).toEqual({ policyEpoch: 0, policyDigest: null });
  await expect(ledger.advancePolicyEpoch(0, 'bad')).rejects.toThrow('INVALID_POLICY_DIGEST');
  await expect(ledger.issueGrant({ ...grant, grantId: 'early', policyEpoch: 1 })).rejects.toThrow('STALE_POLICY_EPOCH');
  expect(await other.advancePolicyEpoch(0, first)).toEqual({ policyEpoch: 1, policyDigest: first });
  await expect(ledger.advancePolicyEpoch(0, second)).rejects.toThrow('POLICY_EPOCH_CONFLICT');
  await ledger.issueGrant({ ...grant, grantId: 'ok', policyEpoch: 1 });
  expect((await other.getGrant('ok')).policyEpoch).toBe(1);
  await other.advancePolicyEpoch(1, second);
  expect(await ledger.currentPolicyEpoch()).toEqual({ policyEpoch: 2, policyDigest: second });
  await expect(ledger.issueGrant({ ...grant, grantId: 'old', policyEpoch: 1 })).rejects.toThrow('STALE_POLICY_EPOCH');
});

it('consumes an approval note globally even after revocation', async ctx => {
  const { ledger, other } = await setup(ctx);
  const input = { ...grant, grantId: 'with-note', approvalNoteRef: 'project/1/note/42' };
  await ledger.issueGrant(input);
  expect(await other.getGrant(input.grantId)).toMatchObject({ ...input, expiresAt: new Date(input.expiresAt).toISOString() });
  await ledger.revokeGrant(input.grantId);
  await expect(other.issueGrant({ ...input, resourceScope: 'another', grantId: 'again' }))
    .rejects.toThrow('DUPLICATE_APPROVAL_NOTE');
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

it.for(['receipts', 'item_exceptions', 'checkpoints'])('verifies only the signed tail and detects damage in %s', async (table, ctx) => {
  const { ledger, db, send, settle } = await setup(ctx);
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  expect(await ledger.readFactsSinceCheckpoint()).toMatchObject({ checkpointSequence: 0, receipts: [{ seq: 1 }],
    exceptions: [{ seq: 1 }], hasPendingReconcile: false });
  await ledger.exportSignedCheckpoint();
  const sent = await send();
  expect(await ledger.readFactsSinceCheckpoint(resourceScope)).toEqual({ checkpointSequence: 1, receipts: [],
    exceptions: [], hasPendingReconcile: true });
  await settle(sent.attemptId, 'PROVEN_NO_EFFECT', 0);
  expect(await ledger.readFactsSinceCheckpoint('unrelated')).toMatchObject({ receipts: [], exceptions: [] });
  await db.client.execute("UPDATE receipts SET body='damaged-prefix' WHERE seq=1");
  expect(await ledger.readFactsSinceCheckpoint()).toMatchObject({ checkpointSequence: 1, receipts: [{ seq: 2 }],
    exceptions: [{ seq: 2 }], hasPendingReconcile: false });
  await expect(ledger.exportSignedCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
  await db.client.execute(`UPDATE ${table} SET body='damaged' WHERE seq=?`, [table === 'checkpoints' ? 1 : 2]);
  await expect(ledger.readFactsSinceCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
});

it('checks prefix counts even when the largest sequence is intact', async ctx => {
  const { ledger, db, send, settle } = await setup(ctx);
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  await ledger.exportSignedCheckpoint();
  await settle((await send()).attemptId);
  await db.client.execute('DELETE FROM receipts WHERE seq=1');
  await expect(ledger.readFactsSinceCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
});

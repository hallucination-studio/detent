import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createTestDatabase } from '../../storage/tests/mysql-harness.js';
import { CLEARINGHOUSE_MIGRATIONS_DIR, EffectClearinghouse, type Outcome } from '../src/index.js';

const resourceScope = 's';
const grant = {
  grantId: 'g', resourceScope, issueRef: '#1', changeDigest: 'a', authorizedTargetsDigest: 'b',
  grantedBudget: 4, expiresAt: '2099-01-01T00:00:00Z', approverId: 'actor',
};
const key = Buffer.alloc(32, 1);
let ledger: EffectClearinghouse, other: EffectClearinghouse, id: number;
let db: Awaited<ReturnType<typeof createTestDatabase>>;

beforeEach(async () => {
  id = 0;
  db = await createTestDatabase([{ domain: 'clearinghouse', dir: CLEARINGHOUSE_MIGRATIONS_DIR }]);
  ledger = new EffectClearinghouse(db.client, key);
  other = new EffectClearinghouse(db.createClient(), key, { ownsClient: true });
  await ledger.issueGrant(grant);
});
afterEach(async () => {
  try {
    await ledger?.close();
    await other?.close();
  } finally { await db?.close(); }
});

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

it('uses seven InnoDB tables and requires an explicit signing key', async () => {
  const tables = await db.client.query(`SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.tables
    WHERE table_schema=DATABASE() AND table_name <> 'detent_schema_migrations'`);
  expect(tables.map(t => t.name).sort()).toEqual(['budget_reservations', 'checkpoints', 'effect_attempts',
    'grants', 'item_exceptions', 'ledger_heads', 'receipts']);
  for (const table of tables) expect(table.engine).toBe('InnoDB');
  // @ts-expect-error Verify runtime rejection for JavaScript callers too.
  expect(() => new EffectClearinghouse(db.client)).toThrow('INVALID_KEY');
  expect(() => new EffectClearinghouse(db.client, Buffer.alloc(31))).toThrow('INVALID_KEY');
});

it('shares cumulative consumed + reserved across independent grants and connections', async () => {
  await other.issueGrant({ ...grant, grantId: 'second', issueRef: '#2' });
  await settle((await send(2)).attemptId, 'CONFIRMED', 2, 2);
  await reserve(1, other, 'second');
  await expect(reserve(2)).rejects.toThrow('BUDGET_EXCEEDED');
  const last = await reserve();
  await expect(reserve(1, other, 'second')).rejects.toThrow('BUDGET_EXCEEDED');
  await expect(prepare(last)).rejects.toThrow('DUPLICATE_EFFECT');
  expect(await ledger.getReservation(last.reservationId)).toMatchObject({ free: 1, consumed: 0 });
});

it('fences at both boundaries, releases unspent units and blocks a revoked sender', async () => {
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

it('refuses invalid budgets, expiry and inconsistent bindings', async () => {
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

it.each(['CONFIRMED','CLOSED_WITH_REMAINDER'] as const)('PARTIAL → %s charges all units exactly once', async outcome => {
  const a = await send(3);
  await ledger.releaseReservation(a.reservationId);
  await expect(settle(a.attemptId, 'CLOSED_WITH_REMAINDER', 1, 3)).rejects.toThrow('INVALID_TRANSITION');
  await settle(a.attemptId, 'PARTIAL', 1, 3);
  expect(await ledger.getReservation(a.reservationId)).toMatchObject({ reserved: 2, consumed: 1, released: 0 });
  await expect(reserve()).rejects.toThrow('PENDING_RECONCILE');
  await expect(settle(a.attemptId, 'PROVEN_NO_EFFECT', 0, 3)).rejects.toThrow();
  const before = await ledger.buildAggregateReceipt(resourceScope);
  expect(before).toMatchObject({ confirmed: 1, pending: 1, settled: false, exceptions: [{ kind: 'PARTIAL' }] });
  const n = outcome === 'CONFIRMED' ? 3 : 1;
  await settle(a.attemptId, outcome, n, 3);
  await expect(settle(a.attemptId, outcome, n, 3)).rejects.toThrow('INVALID_TRANSITION');
  expect(await ledger.getReservation(a.reservationId)).toMatchObject({ reserved: 0, consumed: 3, released: 0 });
  await expect(prepare(await reserve())).rejects.toThrow('DUPLICATE_EFFECT');
  expect(await ledger.exportSignedCheckpoint()).toMatchObject({ previousCheckpointDigest: before.checkpointDigest });
  expect(await other.buildAggregateReceipt(resourceScope)).toMatchObject({ confirmed: n, pending: 0, settled: true });
});

it('retains uncertainty until proven absent, then permits the same stable key', async () => {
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

it('signs the aggregate, redacts skipped targets and scopes the history', async () => {
  await ledger.recordException({ ...grant, attemptId: 'id', effectId: 'k', targetDigest: 'secret',
    kind: 'SKIPPED', reasonCode: 'DRIFT', detail: 'changed' });
  expect(await ledger.listExceptions('other')).toEqual([]);
  const receipt = await other.buildAggregateReceipt(resourceScope);
  expect(JSON.stringify(receipt)).not.toContain('secret');
  expect(receipt).toMatchObject({ settled: true, expected: 4, signature: expect.stringMatching(/^[a-f0-9]{64}$/),
    exceptions: [{ targetRef: expect.stringMatching(/^R-/), attemptId: 'id', effectId: 'k', reasonCode: 'DRIFT' }] });
});

it.each(['receipts', 'item_exceptions', 'checkpoints'])('detects tampering in %s', async table => {
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  await ledger.exportSignedCheckpoint();
  await ledger.exportSignedCheckpoint();
  const [row] = await db.client.query<{ body: Buffer }>(`SELECT body FROM ${table} WHERE seq=1`);
  const forged = { ...JSON.parse(row.body.toString()), signature: 'forged' };
  await db.client.execute(`UPDATE ${table} SET body=? WHERE seq=1`, [Buffer.from(JSON.stringify(forged))]);
  await expect(other.exportSignedCheckpoint()).rejects.toThrow('AUDIT_TAMPERED');
});

it.each(['receipts', 'item_exceptions', 'checkpoints'])('detects deletion from %s on aggregate reuse', async table => {
  await settle((await send()).attemptId, 'PROVEN_NO_EFFECT', 0);
  await ledger.exportSignedCheckpoint();
  await db.client.execute(`DELETE FROM ${table}`);
  await expect(ledger.buildAggregateReceipt(resourceScope)).rejects.toThrow('AUDIT_TAMPERED');
});

it('fails closed through an outage including reads and settlement', async () => {
  const a = await send();
  ledger.setAvailable(false);
  for (const action of [() => reserve(), () => settle(a.attemptId), () => ledger.issueGrant(grant),
    () => ledger.listReceipts(), () => ledger.getGrant('g'), () => ledger.exportSignedCheckpoint()])
    await expect(action()).rejects.toThrow('CLEARINGHOUSE_UNAVAILABLE');
  ledger.setAvailable(true);
  expect(await ledger.hasPendingReconcile(resourceScope)).toBe(true);
});

it('recovers a crash gap as an itemized uncertainty exactly once before reconciliation', async () => {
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

it('rejects a validly signed receipt replayed at a different position', async () => {
  await settle((await send()).attemptId);
  await db.client.execute('INSERT INTO receipts(seq,attempt_id,key_id,body) SELECT 2,attempt_id,key_id,body FROM receipts');
  await expect(ledger.listReceipts()).rejects.toThrow('AUDIT_TAMPERED');
});

it('O(1) checkpoints stay <= 1024 bytes and repeated buildAggregateReceipt writes zero extra checkpoints when unchanged', async () => {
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

it('50 concurrent grants/reservations against one authorized target set never exceed the budget ceiling', async () => {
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

it('rolled-back receipt sequence allocation leaves zero gaps for the next committed receipt', async () => {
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

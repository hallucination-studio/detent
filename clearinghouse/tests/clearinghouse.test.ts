import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { EffectClearinghouse, type Outcome } from '../src/index.js';

const resourceScope = 's';
const grant = {
  grantId: 'g', resourceScope, issueRef: '#1', changeDigest: 'a', authorizedTargetsDigest: 'b',
  grantedBudget: 4, expiresAt: '2099-01-01T00:00:00Z', approverId: 'actor',
};
const key = Buffer.alloc(32, 1);
let ledger: EffectClearinghouse, other: EffectClearinghouse, db: DatabaseSync, dir: string, id: number;

beforeEach(() => {
  id = 0;
  dir = mkdtempSync(join(tmpdir(), 'wave-ledger-'));
  const file = join(dir, 'db');
  ledger = new EffectClearinghouse(file, key);
  other = new EffectClearinghouse(file, key);
  db = new DatabaseSync(file);
  ledger.issueGrant(grant);
});
afterEach(() => {
  db.close();
  ledger.close();
  other.close();
  rmSync(dir, { recursive: true });
});

function reserve(requestedBudget = 1, via = ledger, grantId = 'g') {
  const r = { reservationId: String(++id), resourceScope, grantId };
  const fencingEpoch = via.reserveAndAcquireEpoch({ ...r, requestedBudget });
  return { ...r, fencingEpoch };
}

function prepare(r: ReturnType<typeof reserve>, totalCount = 1) {
  const attemptId = String(++id);
  ledger.prepareAttempt({ ...r, effectId: 'stable', targetDigest: 'private', attemptId, totalCount });
  return attemptId;
}

function send(n = 1) {
  const r = reserve(n);
  const attemptId = prepare(r, n);
  ledger.markMayHaveApplied(attemptId, r.fencingEpoch);
  return { ...r, attemptId };
}

function settle(attemptId: string, outcome: Outcome = 'CONFIRMED', appliedCount = 1, totalCount = 1) {
  return ledger.settleAttempt({ attemptId, outcome, appliedCount, totalCount,
    evidenceDigest: 'proof', evidenceSummary: 'observed' });
}

it('uses six strict tables and a WAL on disk', () => {
  expect(db.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal');
  expect(db.prepare('PRAGMA table_list').all().filter(t => t.strict)).toHaveLength(6);
  expect(() => new EffectClearinghouse(':memory:', Buffer.alloc(8))).toThrow('INVALID_KEY');
});

it('shares cumulative consumed + reserved across independent grants and connections', () => {
  other.issueGrant({ ...grant, grantId: 'second', issueRef: '#2' });
  settle(send(2).attemptId, 'CONFIRMED', 2, 2);
  reserve(1, other, 'second');
  expect(() => reserve(2)).toThrow('BUDGET_EXCEEDED');
  const last = reserve();
  expect(() => reserve(1, other, 'second')).toThrow('BUDGET_EXCEEDED');
  expect(() => prepare(last)).toThrow('DUPLICATE_EFFECT');
  expect(ledger.getReservation(last.reservationId)).toMatchObject({ free: 1, consumed: 0 });
});

it('fences at both boundaries, releases unspent units and blocks a revoked sender', () => {
  const stale = reserve(2);
  const old = prepare(stale);
  const fresh = reserve(1, other);
  expect(fresh.fencingEpoch).toBeGreaterThan(stale.fencingEpoch);
  expect(() => prepare(stale)).toThrow('STALE_FENCING_EPOCH');
  expect(() => ledger.markMayHaveApplied(old, stale.fencingEpoch)).toThrow('STALE_FENCING_EPOCH');
  expect(() => prepare(fresh)).toThrow('DUPLICATE_EFFECT');
  ledger.markAborted(old, 'stale');
  ledger.releaseReservation(stale.reservationId);
  expect(ledger.getReservation(stale.reservationId)).toMatchObject({ state: 'RELEASED', released: 2, reserved: 0 });
  const attempt = prepare(fresh);
  expect(() => settle(attempt)).toThrow('INVALID_TRANSITION');
  other.revokeGrant('g');
  expect(() => ledger.markMayHaveApplied(attempt, fresh.fencingEpoch)).toThrow('GRANT_REVOKED');
  expect(() => reserve()).toThrow('GRANT_REVOKED');
});

it('refuses invalid budgets, expiry and inconsistent bindings', () => {
  const r = { resourceScope, grantId: 'g', requestedBudget: 1, reservationId: 'r' };
  expect(() => ledger.reserveAndAcquireEpoch({ ...r, resourceScope: 'x' })).toThrow('SCOPE_MISMATCH');
  expect(() => ledger.reserveAndAcquireEpoch({ ...r, nowIso: grant.expiresAt })).toThrow('GRANT_EXPIRED');
  for (const n of [-1, 0, 1.1, NaN, Infinity, 5]) expect(() => reserve(n)).toThrow('BUDGET_EXCEEDED');
  const reserved = reserve();
  expect(() => prepare({ ...reserved, grantId: 'x' })).toThrow('BINDING_MISMATCH');
  expect(() => prepare(reserved, 2)).toThrow('INVALID_ALLOCATION');
  ledger.releaseReservation(reserved.reservationId);
  expect(() => prepare(reserved)).toThrow('INVALID_ALLOCATION');
});

it.each(['CONFIRMED','CLOSED_WITH_REMAINDER'] as const)('PARTIAL → %s charges all units exactly once', outcome => {
  const a = send(3);
  ledger.releaseReservation(a.reservationId);
  expect(() => settle(a.attemptId, 'CLOSED_WITH_REMAINDER', 1, 3)).toThrow('INVALID_TRANSITION');
  settle(a.attemptId, 'PARTIAL', 1, 3);
  expect(ledger.getReservation(a.reservationId)).toMatchObject({ reserved: 2, consumed: 1, released: 0 });
  expect(() => reserve()).toThrow('PENDING_RECONCILE');
  expect(() => settle(a.attemptId, 'PROVEN_NO_EFFECT', 0, 3)).toThrow();
  const before = ledger.buildAggregateReceipt(resourceScope);
  expect(before).toMatchObject({ confirmed: 1, pending: 1, settled: false, exceptions: [{ kind: 'PARTIAL' }] });
  const n = outcome === 'CONFIRMED' ? 3 : 1;
  settle(a.attemptId, outcome, n, 3);
  expect(() => settle(a.attemptId, outcome, n, 3)).toThrow('INVALID_TRANSITION');
  expect(ledger.getReservation(a.reservationId)).toMatchObject({ reserved: 0, consumed: 3, released: 0 });
  expect(() => prepare(reserve())).toThrow('DUPLICATE_EFFECT');
  expect(ledger.exportSignedCheckpoint()).toMatchObject({ previousCheckpointDigest: before.checkpointDigest });
  expect(other.buildAggregateReceipt(resourceScope)).toMatchObject({ confirmed: n, pending: 0, settled: true });
});

it('retains uncertainty until proven absent, then permits the same stable key', () => {
  const a = send();
  ledger.releaseReservation(a.reservationId);
  expect(() => ledger.markAborted(a.attemptId, 'timeout')).toThrow('INVALID_TRANSITION');
  expect(() => settle(a.attemptId, 'PROVEN_NO_EFFECT', 1)).toThrow('INVALID_TRANSITION');
  expect(ledger.getReservation(a.reservationId).reserved).toBe(1);
  expect(other.listPendingAttempts(resourceScope)[0].state).toBe('MAY_HAVE_APPLIED');
  settle(a.attemptId, 'PROVEN_NO_EFFECT', 0);
  expect(ledger.getReservation(a.reservationId).released).toBe(1);
  settle(send().attemptId);
  expect(ledger.listReceipts(resourceScope)).toHaveLength(2);
});

it('signs the aggregate, redacts skipped targets and scopes the history', () => {
  ledger.recordException({ ...grant, attemptId: 'id', effectId: 'k', targetDigest: 'secret',
    kind: 'SKIPPED', reasonCode: 'DRIFT', detail: 'changed' });
  expect(ledger.listExceptions('other')).toEqual([]);
  const receipt = other.buildAggregateReceipt(resourceScope);
  expect(JSON.stringify(receipt)).not.toContain('secret');
  expect(receipt).toMatchObject({ settled: true, expected: 4, signature: expect.stringMatching(/^[a-f0-9]{64}$/),
    exceptions: [{ targetRef: expect.stringMatching(/^R-/), attemptId: 'id', effectId: 'k', reasonCode: 'DRIFT' }] });
});

it.each(['receipts', 'item_exceptions', 'checkpoints'])('detects tampering in %s', table => {
  settle(send().attemptId, 'PROVEN_NO_EFFECT', 0);
  ledger.exportSignedCheckpoint();
  ledger.exportSignedCheckpoint();
  db.exec(`UPDATE ${table} SET body=json_set(body,'$.signature','forged') WHERE rowid=1`);
  expect(() => other.exportSignedCheckpoint()).toThrow('AUDIT_TAMPERED');
});

it('detects removed signed facts through a prior checkpoint', () => {
  settle(send().attemptId);
  ledger.exportSignedCheckpoint();
  db.exec('DELETE FROM receipts');
  expect(() => ledger.buildAggregateReceipt(resourceScope)).toThrow('AUDIT_TAMPERED');
});

it('fails closed through an outage including reads and settlement', () => {
  const a = send();
  ledger.setAvailable(false);
  for (const action of [() => reserve(), () => settle(a.attemptId), () => ledger.issueGrant(grant),
    () => ledger.listReceipts(), () => ledger.getGrant('g'), () => ledger.exportSignedCheckpoint()])
    expect(action).toThrow('CLEARINGHOUSE_UNAVAILABLE');
  ledger.setAvailable(true);
  expect(ledger.hasPendingReconcile(resourceScope)).toBe(true);
});

it('recovers a crash gap as an itemized uncertainty exactly once before reconciliation', () => {
  const a = send();
  ledger.close();
  for (let i = 0; i < 2; i++) {
    expect(other.buildAggregateReceipt(resourceScope)).toMatchObject({
      pending: 1, settled: false, confirmed: 0,
      exceptions: [{ attemptId: a.attemptId, kind: 'UNCERTAIN', reasonCode: 'EVIDENCE_PENDING' }],
    });
  }
  expect(other.getReservation(a.reservationId).reserved).toBe(1);
});

it('rejects a validly signed receipt replayed at a different position', () => {
  settle(send().attemptId);
  db.exec('INSERT INTO receipts(attemptId,body) SELECT attemptId,body FROM receipts');
  expect(() => ledger.listReceipts()).toThrow('AUDIT_TAMPERED');
});

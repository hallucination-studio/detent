import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import type {
  AggregateReceipt, Anchor, Attempt, Grant, ItemException, ExceptionInput, Preparation,
  Receipt, Reservation, Settlement, Signed,
} from './types.js';

function requireValid(condition: unknown, code: string): asserts condition {
  if (!condition) throw Error(code);
}
const units = (n: number) => Number.isSafeInteger(n) && n > 0;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export class EffectClearinghouse {
  readonly #db: DatabaseSync;
  readonly #key: Buffer;
  #available = true;

  constructor(file: string, key: Uint8Array = randomBytes(32)) {
    this.#key = Buffer.from(key);
    requireValid(this.#key.length >= 32, 'INVALID_KEY');
    this.#db = new DatabaseSync(file);
    this.#db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=FULL;
      PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS grants (
        grantId TEXT PRIMARY KEY, issueRef TEXT NOT NULL, resourceScope TEXT NOT NULL,
        changeDigest TEXT NOT NULL, authorizedTargetsDigest TEXT NOT NULL,
        grantedBudget INTEGER NOT NULL CHECK(grantedBudget>0),
        expiresAt TEXT NOT NULL, approverId TEXT NOT NULL, authorization TEXT NOT NULL, singleUse INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS budget_reservations (
        reservationId TEXT PRIMARY KEY, grantId TEXT NOT NULL REFERENCES grants,
        resourceScope TEXT NOT NULL, fencingEpoch INTEGER NOT NULL,
        requestedBudget INTEGER NOT NULL, free INTEGER NOT NULL CHECK(free>=0),
        consumed INTEGER NOT NULL DEFAULT 0, released INTEGER NOT NULL DEFAULT 0,
        state TEXT NOT NULL DEFAULT 'RESERVED' CHECK(state IN ('RESERVED','RELEASED')),
        CHECK(consumed>=0 AND released>=0 AND consumed+released+free<=requestedBudget),
        UNIQUE(resourceScope, fencingEpoch)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS effect_attempts (
        attemptId TEXT PRIMARY KEY, reservationId TEXT NOT NULL REFERENCES budget_reservations,
        grantId TEXT NOT NULL REFERENCES grants, resourceScope TEXT NOT NULL, fencingEpoch INTEGER NOT NULL,
        effectId TEXT NOT NULL, targetDigest TEXT NOT NULL, state TEXT NOT NULL,
        totalCount INTEGER NOT NULL CHECK(totalCount>0), appliedCount INTEGER NOT NULL DEFAULT 0, reason TEXT,
        CHECK(state IN ('PREPARED','MAY_HAVE_APPLIED','CONFIRMED','PROVEN_NO_EFFECT',
          'PARTIAL','CLOSED_WITH_REMAINDER','ABORTED')), CHECK(appliedCount BETWEEN 0 AND totalCount)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS active_effect ON effect_attempts(effectId)
        WHERE state NOT IN ('PROVEN_NO_EFFECT','ABORTED','RELEASED');
      CREATE INDEX IF NOT EXISTS by_scope ON effect_attempts(resourceScope,state);
      CREATE TABLE IF NOT EXISTS receipts (
        seq INTEGER PRIMARY KEY, attemptId TEXT NOT NULL REFERENCES effect_attempts, body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS item_exceptions (
        seq INTEGER PRIMARY KEY, grantId TEXT NOT NULL REFERENCES grants, body TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS checkpoints (sequence INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT;
    `);
  }

  close() { this.#available = false; if (this.#db.isOpen) this.#db.close(); }
  setAvailable(available: boolean) { this.#available = available; }
  assertAvailable() { requireValid(this.#available && this.#db.isOpen, 'CLEARINGHOUSE_UNAVAILABLE'); }

  #write<T>(action: () => T): T {
    this.assertAvailable();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  issueGrant(g: Grant) {
    this.#write(() => {
      requireValid(units(g.grantedBudget) && Number.isFinite(Date.parse(g.expiresAt)) &&
        g.grantId && g.issueRef && g.approverId && g.changeDigest && g.authorizedTargetsDigest && g.resourceScope,
        'INVALID_GRANT');
      this.#db.prepare('INSERT INTO grants VALUES (?,?,?,?,?,?,?,?,?,?,0)').run(
        g.grantId, g.issueRef, g.resourceScope, g.changeDigest, g.authorizedTargetsDigest,
        g.grantedBudget, g.expiresAt, g.approverId, g.authorization ?? '', Number(g.singleUse ?? false));
    });
  }

  revokeGrant(grantId: string) {
    this.#write(() => {
      requireValid(this.#db.prepare('UPDATE grants SET revoked=1 WHERE grantId=?').run(grantId).changes,
        'GRANT_NOT_FOUND');
    });
  }

  getGrant(grantId: string, nowIso = new Date().toISOString()) {
    this.assertAvailable();
    const g = this.#db.prepare('SELECT * FROM grants WHERE grantId=?').get(grantId) as
      (Grant & { revoked: number }) | undefined;
    requireValid(g, 'GRANT_NOT_FOUND');
    requireValid(!g.revoked, 'GRANT_REVOKED');
    requireValid(Date.parse(nowIso) < Date.parse(g.expiresAt), 'GRANT_EXPIRED');
    return { ...g, singleUse: Boolean(g.singleUse) };
  }

  listPendingAttempts(resourceScope: string) {
    this.assertAvailable();
    return this.#db.prepare(`SELECT * FROM effect_attempts WHERE resourceScope=?
      AND state IN ('MAY_HAVE_APPLIED','PARTIAL')`).all(resourceScope) as unknown as Attempt[];
  }

  hasPendingReconcile(resourceScope: string) { return this.listPendingAttempts(resourceScope).length > 0; }

  getReservation(id: string) {
    this.assertAvailable();
    const r = this.#db.prepare(`SELECT *, requestedBudget-consumed-released AS reserved
      FROM budget_reservations WHERE reservationId=?`).get(id);
    requireValid(r, 'RESERVATION_NOT_FOUND');
    return r as unknown as Reservation & { reserved: number };
  }

  #epoch(scope: string) {
    return Number(this.#db.prepare('SELECT COALESCE(MAX(fencingEpoch),0) AS n FROM budget_reservations WHERE resourceScope=?')
      .get(scope)!.n);
  }

  reserveAndAcquireEpoch(r: Pick<Reservation, 'reservationId' | 'grantId' | 'resourceScope' | 'requestedBudget'>
    & { nowIso?: string }) {
    return this.#write(() => {
      const grant = this.getGrant(r.grantId, r.nowIso);
      requireValid(grant.resourceScope === r.resourceScope, 'SCOPE_MISMATCH');
      requireValid(!this.hasPendingReconcile(r.resourceScope), 'PENDING_RECONCILE');
      if (grant.singleUse) requireValid(!this.#db.prepare(
        'SELECT 1 FROM budget_reservations WHERE grantId=?').get(grant.grantId), 'GRANT_SPENT');
      // A second grant for the same frozen set does not replenish its ceiling.
      const used = this.#db.prepare(`SELECT COALESCE(SUM(requestedBudget-released),0) AS n
        FROM budget_reservations JOIN grants USING(grantId)
        WHERE grants.resourceScope=? AND authorizedTargetsDigest=?`)
        .get(r.resourceScope, grant.authorizedTargetsDigest)!.n;
      requireValid(units(r.requestedBudget) && r.requestedBudget <= grant.grantedBudget - Number(used),
        'BUDGET_EXCEEDED');
      const epoch = this.#epoch(r.resourceScope) + 1;
      this.#db.prepare(`INSERT INTO budget_reservations
        (reservationId,grantId,resourceScope,fencingEpoch,requestedBudget,free) VALUES (?,?,?,?,?,?)`)
        .run(r.reservationId, r.grantId, r.resourceScope, epoch, r.requestedBudget, r.requestedBudget);
      return epoch;
    });
  }

  prepareAttempt(p: Preparation) {
    this.#write(() => {
      const r = this.getReservation(p.reservationId);
      requireValid(r.grantId === p.grantId && r.resourceScope === p.resourceScope, 'BINDING_MISMATCH');
      requireValid(r.fencingEpoch === p.fencingEpoch && this.#epoch(r.resourceScope) === p.fencingEpoch,
        'STALE_FENCING_EPOCH');
      this.getGrant(r.grantId);
      const n = p.totalCount ?? 1;
      requireValid(r.state === 'RESERVED' && p.attemptId && p.effectId && p.targetDigest && units(n) && n <= r.free, 'INVALID_ALLOCATION');
      const existing = this.#db.prepare(`SELECT 1 FROM effect_attempts WHERE effectId=?
        AND state NOT IN ('PROVEN_NO_EFFECT','ABORTED','RELEASED')`).get(p.effectId);
      requireValid(!existing, 'DUPLICATE_EFFECT');
      this.#db.prepare('UPDATE budget_reservations SET free=free-? WHERE reservationId=?').run(n,p.reservationId);
      this.#db.prepare(`INSERT INTO effect_attempts VALUES (?,?,?,?,?,?,?,'PREPARED',?,0,NULL)`)
        .run(p.attemptId, p.reservationId, p.grantId, p.resourceScope, p.fencingEpoch, p.effectId, p.targetDigest, n);
    });
  }

  #attempt(id: string) {
    const a = this.#db.prepare('SELECT * FROM effect_attempts WHERE attemptId=?').get(id);
    requireValid(a, 'ATTEMPT_NOT_FOUND');
    return a as unknown as Attempt;
  }

  markMayHaveApplied(attemptId: string, fencingEpoch: number) {
    this.#write(() => {
      const a = this.#attempt(attemptId);
      requireValid(a.fencingEpoch === fencingEpoch && this.#epoch(a.resourceScope) === fencingEpoch,
        'STALE_FENCING_EPOCH');
      requireValid(a.state === 'PREPARED', 'INVALID_TRANSITION');
      this.getGrant(a.grantId);
      this.#db.prepare("UPDATE effect_attempts SET state='MAY_HAVE_APPLIED' WHERE attemptId=?").run(attemptId);
    });
  }

  markAborted(attemptId: string, reason: string) {
    this.#write(() => {
      const a = this.#attempt(attemptId);
      requireValid(a.state === 'PREPARED', 'INVALID_TRANSITION');
      this.#db.prepare("UPDATE effect_attempts SET state='ABORTED', reason=? WHERE attemptId=?").run(reason, attemptId);
      this.#db.prepare('UPDATE budget_reservations SET released=released+? WHERE reservationId=?')
        .run(a.totalCount, a.reservationId);
      this.#appendException({ ...a, kind: 'FAILED', reasonCode: 'PRE_SEND_REJECTED', detail: '未发出' });
    });
  }

  releaseReservation(reservationId: string) {
    this.#write(() => {
      this.getReservation(reservationId);
      // Only units never bound to an attempt can be returned here.
      this.#db.prepare(`UPDATE budget_reservations SET released=released+free,free=0,state='RELEASED'
        WHERE reservationId=?`).run(reservationId);
    });
  }

  #sign<T extends object>(data: T): Signed<T> {
    const signature = createHmac('sha256', this.#key).update(JSON.stringify(data)).digest('hex');
    return { ...data, signature };
  }

  #readSigned<T extends object>(body: string): Signed<T> {
    let value;
    try { value = JSON.parse(body); }
    catch { throw Error('AUDIT_TAMPERED'); }
    requireValid(value && typeof value === 'object', 'AUDIT_TAMPERED');
    const { signature, ...data } = value;
    requireValid(typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature) &&
      timingSafeEqual(Buffer.from(this.#sign(data).signature), Buffer.from(signature)), 'AUDIT_TAMPERED');
    return value;
  }

  settleAttempt(s: Settlement, exception?: Pick<ExceptionInput, 'kind' | 'reasonCode' | 'detail'>): Receipt {
    return this.#write(() => {
      const a = this.#attempt(s.attemptId);
      const { appliedCount: n, totalCount: total, outcome } = s;
      const partial = a.state === 'PARTIAL';
      requireValid(partial || a.state === 'MAY_HAVE_APPLIED', 'INVALID_TRANSITION');
      requireValid(total === a.totalCount &&
        Number.isSafeInteger(n) && n >= a.appliedCount && n <= total &&
        s.evidenceDigest && s.evidenceSummary, 'INVALID_SETTLEMENT');
      requireValid((outcome === 'PROVEN_NO_EFFECT' && n === 0 && !partial) ||
        (outcome === 'CONFIRMED' && n === total) ||
        (outcome === 'PARTIAL' && !partial && n > 0 && n < total) ||
        (outcome === 'CLOSED_WITH_REMAINDER' && partial && n < total), 'INVALID_TRANSITION');
      const release = outcome === 'PROVEN_NO_EFFECT' ? total : 0;
      // An accepted remainder is charged conservatively and cannot fund a retry.
      const charge = (outcome === 'CLOSED_WITH_REMAINDER' ? total : n) - a.appliedCount;
      this.#db.prepare('UPDATE budget_reservations SET consumed=consumed+?,released=released+? WHERE reservationId=?')
        .run(charge, release, a.reservationId);
      this.#db.prepare('UPDATE effect_attempts SET state=?,appliedCount=? WHERE attemptId=?')
        .run(outcome, n, a.attemptId);
      const { changeDigest, authorizedTargetsDigest } = this.#db.prepare(
        'SELECT changeDigest,authorizedTargetsDigest FROM grants WHERE grantId=?').get(a.grantId)!;
      const seq = Number(this.#db.prepare('SELECT IFNULL(MAX(seq),0)+1 AS n FROM receipts').get()!.n);
      const receipt = this.#sign({
        seq,
        attemptId: a.attemptId, grantId: a.grantId, resourceScope: a.resourceScope,
        effectId: a.effectId, targetDigest: a.targetDigest, reservationId: a.reservationId,
        fencingEpoch: a.fencingEpoch, changeDigest: String(changeDigest),
        authorizedTargetsDigest: String(authorizedTargetsDigest), outcome, appliedCount: n,
        totalCount: total, evidenceDigest: s.evidenceDigest, evidenceSummary: s.evidenceSummary,
      });
      this.#db.prepare('INSERT INTO receipts(attemptId,body) VALUES (?,?)').run(a.attemptId, JSON.stringify(receipt));
      if (exception) this.#appendException({ ...a, ...exception });
      else if (outcome === 'PARTIAL' || outcome === 'CLOSED_WITH_REMAINDER' || outcome === 'PROVEN_NO_EFFECT') {
        this.#appendException({ ...a, kind: outcome === 'PROVEN_NO_EFFECT' ? 'FAILED' : 'PARTIAL',
          reasonCode: outcome, detail: n + '/' + total });
      }
      return receipt;
    });
  }

  #appendException(input: ExceptionInput) {
    const { grantId, attemptId, effectId, targetDigest, kind, reasonCode, detail } = input;
    const grant = this.#db.prepare('SELECT resourceScope FROM grants WHERE grantId=?').get(grantId);
    requireValid(grant && attemptId && effectId && targetDigest && /^[A-Z0-9_]+$/.test(reasonCode),
      'INVALID_EXCEPTION');
    const resourceScope = String(grant.resourceScope);
    const targetRef = 'R-' + this.#sign({ resourceScope, targetDigest }).signature.slice(0, 20);
    const seq = Number(this.#db.prepare('SELECT IFNULL(MAX(seq),0)+1 AS n FROM item_exceptions').get()!.n);
    const entry = this.#sign({ seq, resourceScope, grantId, attemptId, effectId, targetRef, kind, reasonCode, detail });
    this.#db.prepare('INSERT INTO item_exceptions(grantId,body) VALUES (?,?)').run(grantId, JSON.stringify(entry));
    return entry;
  }

  recordException(input: ExceptionInput) {
    return this.#write(() => this.#appendException(input));
  }

  listExceptions(scope?: string) {
    this.assertAvailable();
    const rows = this.#db.prepare('SELECT * FROM item_exceptions').all();
    return rows.sort((a,b) => Number(a.seq) - Number(b.seq)).map((row, index) => {
      const item = this.#readSigned<ItemException>(String(row.body));
      requireValid(item.seq === row.seq && item.seq === index + 1 && item.grantId === row.grantId && item.kind, 'AUDIT_TAMPERED');
      return item;
    }).filter(item => scope === undefined || item.resourceScope === scope);
  }

  listReceipts(scope?: string) {
    this.assertAvailable();
    const rows = this.#db.prepare('SELECT * FROM receipts').all();
    return rows.sort((a,b) => Number(a.seq) - Number(b.seq)).map((row, index) => {
      const receipt = this.#readSigned<Receipt>(String(row.body));
      requireValid(receipt.seq === row.seq && receipt.seq === index + 1 &&
        receipt.attemptId === row.attemptId && receipt.outcome, 'AUDIT_TAMPERED');
      return receipt;
    }).filter(r => scope === undefined || r.resourceScope === scope);
  }

  #checkpoint(receipts: Receipt[], exceptions: ItemException[]) {
    const receiptDigests = receipts.map(r => sha(JSON.stringify(r)));
    const exceptionDigests = exceptions.map(e => sha(JSON.stringify(e)));
    let previousCheckpointDigest: string | null = null;
    let sequence = 1;
    const rows = this.#db.prepare('SELECT * FROM checkpoints').all();
    for (const row of rows.sort((a,b) => Number(a.sequence) - Number(b.sequence))) {
      const prior = this.#readSigned<Anchor>(String(row.body));
      requireValid(row.sequence === sequence && prior.sequence === sequence &&
        prior.previousCheckpointDigest === previousCheckpointDigest &&
        prior.receiptDigests.every((d,i) => d === receiptDigests[i]) &&
        prior.exceptionDigests.every((d,i) => d === exceptionDigests[i]), 'AUDIT_TAMPERED');
      previousCheckpointDigest = sha(String(row.body));
      sequence++;
    }
    const signed = this.#sign({ sequence, previousCheckpointDigest, receiptDigests, exceptionDigests });
    const body = JSON.stringify(signed);
    this.#db.prepare('INSERT INTO checkpoints VALUES (?,?)').run(sequence, body);
    return { ...signed, digest: sha(body) };
  }

  exportSignedCheckpoint() {
    return this.#write(() => this.#checkpoint(this.listReceipts(), this.listExceptions()));
  }

  buildAggregateReceipt(resourceScope: string, grantId?: string): AggregateReceipt {
    return this.#write(() => {
      const all = this.listReceipts();
      const history = this.listExceptions();
      const matches = (r: { resourceScope: string; grantId: string }) =>
        r.resourceScope === resourceScope && (grantId === undefined || r.grantId === grantId);
      const unresolved = this.listPendingAttempts(resourceScope).filter(matches);
      // A crash can separate a durable pre-send fact from the exception report.
      const reported = new Set(history.map(e => e.attemptId));
      for (const a of unresolved) {
        if (!reported.has(a.attemptId)) history.push(this.#appendException({
          ...a, kind: 'UNCERTAIN', reasonCode: 'EVIDENCE_PENDING', detail: '等待独立对账',
        }));
      }
      const checkpoint = this.#checkpoint(all, history);
      const receipts = all.filter(matches);
      const exceptions = history.filter(matches);
      // Only the last fact for an attempt contributes to its applied units.
      const latest = new Map(receipts.map(r => [r.attemptId, r]));
      const confirmed = [...latest.values()].reduce((sum, r) => sum + r.appliedCount, 0);
      const pending = unresolved.length;
      const expected = Number(this.#db.prepare(`SELECT COALESCE(SUM(n),0) AS n FROM (
        SELECT MAX(grantedBudget) AS n FROM grants WHERE resourceScope=? AND (? IS NULL OR grantId=?)
        GROUP BY authorizedTargetsDigest)`).get(resourceScope, grantId ?? null, grantId ?? null)!.n);
      return this.#sign({
        resourceScope, expected, confirmed, pending, settled: pending === 0,
        signedReceipts: { count: receipts.length, confirmed, digest: sha(JSON.stringify(receipts)) },
        exceptions, checkpointDigest: checkpoint.digest, checkpointSignature: checkpoint.signature,
        sequence: checkpoint.sequence,
      });
    });
  }
}

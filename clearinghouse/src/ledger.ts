import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { decodeHexDigest, decodeUtf8 as str, encodeHexDigest, encodeJsonBlob, encodeUtf8, fromMysqlUtcDatetime,
  isDuplicateKey, MAX_TEXT_ID_BYTES, safeNumber as num, StorageError, toMysqlUtcDatetime,
  type MysqlClient, type MysqlExecutor as Tx } from '../../storage/src/index.js';
import type { AggregateReceipt, Anchor, Attempt, ChangeCoverage, CoverageRequirement, Grant, ItemException,
  ExceptionInput, Preparation, Receipt, Reservation, Settlement, Signed } from './types.js';

type Row = Record<string, unknown>;
type AttemptBinding = Pick<Reservation, 'resourceScope' | 'grantId' | 'reservationId'>;
type Checkpoint = Signed<Anchor> & { digest: string };
type Facts = { receipt: Receipt; exception: ItemException };
type Filter = (fact: Receipt | ItemException) => boolean;
type AuditRow = { seq: string; key_id: Buffer; body: Buffer; attempt_id?: Buffer; grant_id?: Buffer };
const pending = "state IN ('MAY_HAVE_APPLIED','PARTIAL')";
const globalHead = "resource_scope=X''";
const tails = '(SELECT MAX(seq) FROM receipts) AS receipt_tail, (SELECT MAX(seq) FROM item_exceptions) AS exception_tail';
const units = (n: number) => Number.isSafeInteger(n) && n > 0;
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const genesis = sha('detent-chain-v2');
const nextChain = (prev: string, seq: number, body: Buffer) => sha(prev + ':' + seq + ':' + sha(body));
const id = (s: string) => encodeUtf8(s, 256), text = (s: string) => encodeUtf8(s, MAX_TEXT_ID_BYTES);
const digest = (s: string) => encodeUtf8(s, 64);
const inScope = (scope?: string): Filter => r => scope === undefined || r.resourceScope === scope;
function check(ok: unknown, error = 'AUDIT_TAMPERED'): asserts ok {
  if (!ok) throw Error(error);
}
function nextSeq(n: number) {
  check(units(n + 1), 'AUDIT_SEQUENCE_OVERFLOW');
  return n + 1;
}
function attempt(r: Row): Attempt {
  return { attemptId: str(r.attempt_id), reservationId: str(r.reservation_id), grantId: str(r.grant_id),
    resourceScope: str(r.resource_scope), fencingEpoch: num(r.fencing_epoch), effectId: str(r.effect_id),
    targetDigest: str(r.target_digest), state: str(r.state) as Attempt['state'], totalCount: num(r.total_count),
    appliedCount: num(r.applied_count), ...(r.dispatched_at != null && { dispatchedAt: fromMysqlUtcDatetime(r.dispatched_at) }) };
}
function grant(r: Row): Grant & { revoked: boolean } {
  return { grantId: str(r.grant_id), issueRef: str(r.issue_ref), resourceScope: str(r.resource_scope),
    changeDigest: str(r.change_digest), authorizedTargetsDigest: str(r.authorized_targets_digest),
    grantedBudget: num(r.granted_budget), expiresAt: fromMysqlUtcDatetime(r.expires_at), approverId: str(r.approver_id),
    authorization: str(r.authorization), singleUse: !!num(r.single_use), revoked: !!num(r.revoked),
    ...(r.approval_note_ref !== null && { approvalNoteRef: str(r.approval_note_ref) }) };
}
function active(g: ReturnType<typeof grant>, now = new Date().toISOString()) {
  check(!g.revoked, 'GRANT_REVOKED');
  check(Date.parse(now) < Date.parse(g.expiresAt), 'GRANT_EXPIRED');
  return g;
}
function reservation(r: Row): Reservation & { reserved: number } {
  const requestedBudget = num(r.requested_budget), consumed = num(r.consumed), released = num(r.released);
  return { reservationId: str(r.reservation_id), grantId: str(r.grant_id), resourceScope: str(r.resource_scope),
    fencingEpoch: num(r.fencing_epoch), state: str(r.state) as Reservation['state'], free: num(r.free_units),
    requestedBudget, consumed, released, reserved: requestedBudget - consumed - released };
}
async function pendingAttempts(tx: Tx, scope: string) {
  return (await tx.query(`SELECT * FROM effect_attempts WHERE resource_scope=? AND ${pending}`, [text(scope)])).map(attempt);
}
const tables = { grant: 'grants', reservation: 'budget_reservations', attempt: 'effect_attempts' };
async function lookup(tx: Tx, kind: keyof typeof tables, key: string, lock = false) {
  const [row] = await tx.query(`SELECT * FROM ${tables[kind]} WHERE ${kind}_id=?${lock ? ' FOR UPDATE' : ''}`, [id(key)]);
  check(row, kind.toUpperCase() + '_NOT_FOUND');
  return row;
}
// Hints only locate the scope. Lock scope → grant → reservation → attempt before trusting a binding.
async function lockScope(tx: Tx, scope: string, create = false) {
  check(scope, 'SCOPE_MISMATCH');
  const key = [text(scope)];
  const read = () => tx.query('SELECT fencing_epoch FROM ledger_heads WHERE resource_scope=? FOR UPDATE', key);
  const [row] = await read();
  if (row) return num(row.fencing_epoch);
  check(create, 'SCOPE_MISMATCH');
  await tx.execute('INSERT INTO ledger_heads (resource_scope) VALUES (?) ON DUPLICATE KEY UPDATE fencing_epoch=fencing_epoch', key);
  return num((await read())[0].fencing_epoch);
}
async function lockGrant(tx: Tx, grantId: string) {
  const scope = str((await lookup(tx, 'grant', grantId)).resource_scope);
  await lockScope(tx, scope);
  const g = grant(await lookup(tx, 'grant', grantId, true));
  check(g.resourceScope === scope, 'BINDING_MISMATCH');
  return g;
}
async function joined(tx: Tx, b?: AttemptBinding, attemptId?: string, audit = false) {
  if (!b?.resourceScope || !b.grantId || !b.reservationId) return;
  const params = [text(b.resourceScope), id(b.grantId), id(b.reservationId)];
  if (attemptId !== undefined) params.push(id(attemptId));
  const [r] = await tx.query(`SELECT STRAIGHT_JOIN h.fencing_epoch AS head_epoch, g.*, r.reservation_id, r.fencing_epoch,
    ${attemptId === undefined ? 'r.requested_budget,r.free_units,r.consumed,r.released,r.state' :
      'a.attempt_id,a.effect_id,a.target_digest,a.state,a.total_count,a.applied_count,a.dispatched_at'}
    ${audit ? ',ah.receipt_seq,ah.exception_seq,ah.checkpoint_seq,ah.receipt_chain_digest,ah.exception_chain_digest,ah.checkpoint_digest,ah.checkpoint_receipt_seq,ah.checkpoint_exception_seq' : ''}
    FROM ledger_heads h JOIN grants g ON g.resource_scope=h.resource_scope
    JOIN budget_reservations r ON r.grant_id=g.grant_id AND r.resource_scope=g.resource_scope
    ${attemptId === undefined ? '' : `JOIN effect_attempts a ON a.reservation_id=r.reservation_id AND a.grant_id=r.grant_id
      AND a.resource_scope=r.resource_scope AND a.fencing_epoch=r.fencing_epoch`}
    ${audit ? "JOIN ledger_heads ah ON ah.resource_scope=X''" : ''}
    WHERE h.resource_scope=? AND g.grant_id=? AND r.reservation_id=?${attemptId === undefined ? '' : ' AND a.attempt_id=?'} FOR UPDATE`, params);
  return r;
}
async function lockReservation(tx: Tx, reservationId: string, binding?: AttemptBinding, hint?: Row) {
  const row = await joined(tx, binding);
  if (row) return { epoch: num(row.head_epoch), g: grant(row), r: reservation(row) };
  const h = hint ?? await lookup(tx, 'reservation', reservationId);
  const scope = str(h.resource_scope), epoch = await lockScope(tx, scope);
  const g = grant(await lookup(tx, 'grant', str(h.grant_id), true));
  const r = reservation(await lookup(tx, 'reservation', str(h.reservation_id), true));
  check(g.resourceScope === scope && r.resourceScope === scope && r.grantId === g.grantId &&
    r.fencingEpoch === num(h.fencing_epoch), 'BINDING_MISMATCH');
  return { epoch, g, r };
}
async function lockAttempt(tx: Tx, key: string, binding?: AttemptBinding, audit = false) {
  const row = await joined(tx, binding, key, audit);
  if (row) return { a: attempt(row), epoch: num(row.head_epoch), g: grant(row), head: audit ? decodeHead(row) : undefined };
  const hint = await lookup(tx, 'attempt', key);
  const { epoch, g, r } = await lockReservation(tx, str(hint.reservation_id), undefined, hint);
  const a = attempt(await lookup(tx, 'attempt', key, true));
  check(a.resourceScope === r.resourceScope && a.grantId === g.grantId && a.reservationId === r.reservationId &&
    a.fencingEpoch === r.fencingEpoch, 'BINDING_MISMATCH');
  return { epoch, g, a, head: undefined };
}

function decodeHead(row: Row, checkTails = false) {
  try {
    const receiptCount = num(row.receipt_seq), exceptionCount = num(row.exception_seq), sequence = num(row.checkpoint_seq);
    if (checkTails) check(num(row.receipt_tail ?? 0) === receiptCount && num(row.exception_tail ?? 0) === exceptionCount);
    check((receiptCount === 0) === (row.receipt_chain_digest === null) &&
      (exceptionCount === 0) === (row.exception_chain_digest === null) && (sequence === 0) === (row.checkpoint_digest === null));
    return { sequence, checkpointDigest: sequence ? decodeHexDigest(row.checkpoint_digest) : null,
      checkpointReceiptCount: num(row.checkpoint_receipt_seq), checkpointExceptionCount: num(row.checkpoint_exception_seq),
      receiptCount, receiptChainDigest: receiptCount ? decodeHexDigest(row.receipt_chain_digest) : genesis,
      exceptionCount, exceptionChainDigest: exceptionCount ? decodeHexDigest(row.exception_chain_digest) : genesis };
  } catch { throw Error('AUDIT_TAMPERED'); }
}
type Head = ReturnType<typeof decodeHead>;
async function auditHead(tx: Tx, lock = true) {
  // READ COMMITTED readers capture both immutable tails and their head in one statement.
  const [row] = await tx.query(lock ? `SELECT * FROM ledger_heads WHERE ${globalHead} FOR UPDATE` :
    `SELECT *, ${tails} FROM ledger_heads WHERE ${globalHead}`);
  return decodeHead(row, !lock);
}
function checkAnchor(h: Head, a?: Anchor) {
  check((a?.receiptCount ?? 0) === h.checkpointReceiptCount && (a?.exceptionCount ?? 0) === h.checkpointExceptionCount);
}

export class EffectClearinghouse {
  readonly #client: MysqlClient;
  readonly #key: Buffer;
  readonly #keyId: Buffer;
  readonly #verifyKeys = new Map<string, Buffer>();
  readonly #ownsClient: boolean;
  #available = true;
  constructor(client: MysqlClient, key: Uint8Array, options: {
    keyId?: string; verifyKeys?: Readonly<Record<string, Uint8Array>>; ownsClient?: boolean;
  } = {}) {
    check(key instanceof Uint8Array && key.length >= 32, 'INVALID_KEY');
    this.#client = client;
    this.#key = Buffer.from(key);
    const active = options.keyId ?? 'v1';
    this.#keyId = encodeUtf8(active, 128);
    this.#verifyKeys.set(active, this.#key);
    for (const [name, value] of Object.entries(options.verifyKeys ?? {})) {
      encodeUtf8(name, 128);
      check(value instanceof Uint8Array && value.length >= 32 && (name !== active || this.#key.equals(value)), 'INVALID_KEY');
      if (name !== active) this.#verifyKeys.set(name, Buffer.from(value));
    }
    this.#ownsClient = options.ownsClient === true;
  }
  async close(): Promise<void> {
    this.#available = false;
    if (this.#ownsClient) await this.#client.close();
  }
  setAvailable(available: boolean) { this.#available = available; }
  assertAvailable() { check(this.#available && !this.#client.closed, 'CLEARINGHOUSE_UNAVAILABLE'); }
  async #tx<T>(action: (tx: Tx) => Promise<T>, readOnly = false) {
    this.assertAvailable();
    try { return await this.#client.transaction(action, readOnly ? { readOnly: true } : { retries: 5 }); }
    catch (error) {
      if (error instanceof StorageError && error.kind === 'UNAVAILABLE') throw Error('CLEARINGHOUSE_UNAVAILABLE');
      throw error;
    }
  }
  #read<T>(action: (tx: Tx) => Promise<T>) { return this.#tx(action, true); }

  async issueGrant(input: Grant) {
    const g = structuredClone(input);
    await this.#tx(async tx => {
      check(units(g.grantedBudget) && Number.isFinite(Date.parse(g.expiresAt)) && g.grantId && g.issueRef && g.approverId &&
        g.changeDigest && g.authorizedTargetsDigest && g.resourceScope &&
        (g.approvalNoteRef === undefined || g.approvalNoteRef.trim()), 'INVALID_GRANT');
      const note = g.approvalNoteRef === undefined ? null : id(g.approvalNoteRef);
      await lockScope(tx, g.resourceScope, true);
      try {
        await tx.execute(`INSERT INTO grants (grant_id,issue_ref,resource_scope,change_digest,authorized_targets_digest,
          granted_budget,expires_at,approver_id,authorization,single_use,approval_note_ref) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [id(g.grantId), text(g.issueRef), text(g.resourceScope), digest(g.changeDigest), digest(g.authorizedTargetsDigest),
          g.grantedBudget, toMysqlUtcDatetime(g.expiresAt), encodeUtf8(g.approverId, 8192), g.authorization ?? '',
          Number(g.singleUse ?? false), note]);
      } catch (error) {
        if (note && isDuplicateKey(error) && (await tx.query('SELECT 1 FROM grants WHERE approval_note_ref=?', [note])).length)
          throw Error('DUPLICATE_APPROVAL_NOTE');
        throw error;
      }
    });
  }
  async revokeGrant(grantId: string) {
    await this.#tx(async tx => {
      await lockGrant(tx, grantId);
      await tx.execute('UPDATE grants SET revoked=1 WHERE grant_id=?', [id(grantId)]);
    });
  }
  async getGrant(grantId: string, nowIso?: string) {
    return this.#read(async tx => active(grant(await lookup(tx, 'grant', grantId)), nowIso));
  }
  async getReservation(reservationId: string) {
    return this.#read(async tx => reservation(await lookup(tx, 'reservation', reservationId)));
  }
  async listPendingAttempts(resourceScope: string) { return this.#read(tx => pendingAttempts(tx, resourceScope)); }
  async hasPendingReconcile(resourceScope: string) { return (await this.listPendingAttempts(resourceScope)).length > 0; }
  #find(column: 'attempt_id' | 'active_effect_id', key: () => Buffer) {
    return this.#read(async tx => {
      const [r] = await tx.query(`SELECT * FROM effect_attempts WHERE ${column}=?`, [key()]);
      return r ? attempt(r) : undefined;
    });
  }
  async getAttempt(attemptId: string) { return this.#find('attempt_id', () => id(attemptId)); }
  async activeAttempt(effectId: string) { return this.#find('active_effect_id', () => text(effectId)); }

  async reserveAndAcquireEpoch(input: AttemptBinding & { requestedBudget: number; nowIso?: string },
    initial?: Omit<Preparation, keyof Reservation | 'totalCount'>) {
    const { resourceScope, grantId, reservationId, requestedBudget: n, nowIso } = input;
    const first = initial && structuredClone(initial);
    return this.#tx(async tx => {
      const fencingEpoch = await lockScope(tx, resourceScope) + 1;
      check(units(fencingEpoch), 'FENCING_EPOCH_OVERFLOW');
      const g = active(grant(await lookup(tx, 'grant', grantId, true)), nowIso);
      check(g.resourceScope === resourceScope, 'SCOPE_MISMATCH');
      if (g.singleUse) check(!(await tx.query('SELECT 1 FROM budget_reservations WHERE grant_id=? LIMIT 1', [id(grantId)])).length, 'GRANT_SPENT');
      const [used] = await tx.query(`SELECT COALESCE(SUM(requested_budget-released),0) AS n FROM budget_reservations
        JOIN grants USING(grant_id,resource_scope) WHERE resource_scope=? AND authorized_targets_digest=?`,
      [text(resourceScope), digest(g.authorizedTargetsDigest)]);
      check(!(await pendingAttempts(tx, resourceScope)).length, 'PENDING_RECONCILE');
      check(units(n) && n <= g.grantedBudget - num(used.n), 'BUDGET_EXCEEDED');
      await tx.execute('UPDATE ledger_heads SET fencing_epoch=? WHERE resource_scope=?', [fencingEpoch, text(resourceScope)]);
      await tx.execute(`INSERT INTO budget_reservations (reservation_id,grant_id,resource_scope,fencing_epoch,requested_budget,free_units)
        VALUES (?,?,?,?,?,?)`, [id(reservationId), id(grantId), text(resourceScope), fencingEpoch, n, first ? 0 : n]);
      if (first) {
        check(first.attemptId && first.effectId && first.targetDigest, 'INVALID_ALLOCATION');
        await this.#insert(tx, [{ ...first, grantId, reservationId, resourceScope, fencingEpoch, totalCount: n }]);
      }
      return fencingEpoch;
    });
  }
  async #insert(tx: Tx, rows: Required<Preparation>[]) {
    try {
      await tx.execute(`INSERT INTO effect_attempts (attempt_id,reservation_id,grant_id,resource_scope,fencing_epoch,
        effect_id,target_digest,state,total_count) VALUES ${rows.map(() => "(?,?,?,?,?,?,?,'PREPARED',?)").join(',')}`,
      rows.flatMap(r => [id(r.attemptId), id(r.reservationId), id(r.grantId), text(r.resourceScope),
        r.fencingEpoch, text(r.effectId), digest(r.targetDigest), r.totalCount]));
    } catch (error) {
      if (isDuplicateKey(error)) throw Error('DUPLICATE_EFFECT');
      throw error;
    }
  }
  async prepareAttempt(input: Preparation) { return this.#prepare([input]); }
  async prepareAttempts(inputs: readonly Preparation[]) { return this.#prepare(inputs); }
  async #prepare(inputs: readonly Preparation[]) {
    check(inputs.length >= 1 && inputs.length <= 16, 'INVALID_WINDOW');
    const rows = inputs.map(i => ({ ...structuredClone(i), totalCount: i.totalCount ?? 1 })), [p] = rows;
    let n = 0;
    for (const r of rows) {
      check(r.grantId === p.grantId && r.resourceScope === p.resourceScope && r.reservationId === p.reservationId &&
        r.fencingEpoch === p.fencingEpoch, 'BINDING_MISMATCH');
      check(r.attemptId && r.effectId && r.targetDigest && units(r.totalCount), 'INVALID_ALLOCATION');
      n += r.totalCount;
    }
    await this.#tx(async tx => {
      const { epoch, g, r } = await lockReservation(tx, p.reservationId, p);
      check(r.grantId === p.grantId && r.resourceScope === p.resourceScope, 'BINDING_MISMATCH');
      check(r.fencingEpoch === p.fencingEpoch && epoch === p.fencingEpoch, 'STALE_FENCING_EPOCH');
      active(g);
      check(r.state === 'RESERVED' && units(n) && n <= r.free, 'INVALID_ALLOCATION');
      await tx.execute('UPDATE budget_reservations SET free_units=free_units-CAST(? AS UNSIGNED) WHERE reservation_id=?',
        [String(n), id(p.reservationId)]);
      await this.#insert(tx, rows);
    });
  }
  async releasePreparedAttempts(attemptIds: readonly string[], binding: AttemptBinding) {
    check(attemptIds.length >= 1 && attemptIds.length <= 16, 'INVALID_WINDOW');
    const { resourceScope, grantId, reservationId } = binding, ids = attemptIds.map(id);
    await this.#tx(async tx => {
      const { r } = await lockReservation(tx, reservationId, { resourceScope, grantId, reservationId });
      check(r.resourceScope === resourceScope && r.grantId === grantId && r.state === 'RESERVED', 'BINDING_MISMATCH');
      const where = `reservation_id=? AND grant_id=? AND resource_scope=? AND fencing_epoch=?
        AND state='PREPARED' AND attempt_id IN (${ids.map(() => '?').join(',')})`;
      const params = [id(reservationId), id(grantId), text(resourceScope), r.fencingEpoch, ...ids];
      const rows = await tx.query(`SELECT total_count FROM effect_attempts WHERE ${where} FOR UPDATE`, params);
      if (!rows.length) return;
      const n = rows.reduce((sum, row) => num(sum + num(row.total_count)), 0);
      const updated = await tx.execute(`UPDATE effect_attempts SET state='ABORTED',reason='WINDOW_RELEASED' WHERE ${where}`, params);
      check(updated.affectedRows === rows.length, 'BINDING_MISMATCH');
      await tx.execute('UPDATE budget_reservations SET free_units=free_units+CAST(? AS UNSIGNED) WHERE reservation_id=?',
        [String(n), id(reservationId)]);
    });
  }
  async markMayHaveApplied(attemptId: string, fencingEpoch: number, binding?: AttemptBinding) {
    await this.#tx(async tx => {
      const { a, g, epoch } = await lockAttempt(tx, attemptId, binding);
      check(a.fencingEpoch === fencingEpoch && epoch === fencingEpoch, 'STALE_FENCING_EPOCH');
      check(a.state === 'PREPARED', 'INVALID_TRANSITION');
      active(g);
      await tx.execute("UPDATE effect_attempts SET state='MAY_HAVE_APPLIED', dispatched_at=UTC_TIMESTAMP(3) WHERE attempt_id=?", [id(attemptId)]);
    });
  }
  async markAborted(attemptId: string, reason: string) {
    await this.#tx(async tx => {
      const { a } = await lockAttempt(tx, attemptId);
      check(a.state === 'PREPARED', 'INVALID_TRANSITION');
      await tx.execute('UPDATE budget_reservations SET released=released+CAST(? AS UNSIGNED) WHERE reservation_id=?',
        [String(a.totalCount), id(a.reservationId)]);
      await tx.execute("UPDATE effect_attempts SET state='ABORTED', reason=? WHERE attempt_id=?", [reason, id(attemptId)]);
      await this.#exception(tx, await auditHead(tx), a.resourceScope,
        { ...a, kind: 'FAILED', reasonCode: 'PRE_SEND_REJECTED', detail: 'NOT_SENT' });
    });
  }
  async releaseReservation(reservationId: string, options: { onlyIfSettled?: boolean } = {}) {
    await this.#tx(async tx => {
      const { r } = await lockReservation(tx, reservationId);
      if (r.state === 'RELEASED') return;
      if (options.onlyIfSettled && (await tx.query(`SELECT 1 FROM effect_attempts WHERE reservation_id=?
        AND state IN ('PREPARED','MAY_HAVE_APPLIED','PARTIAL') LIMIT 1 FOR UPDATE`, [id(reservationId)])).length) return;
      await tx.execute(`UPDATE budget_reservations SET released=released+free_units,free_units=0,state='RELEASED'
        WHERE reservation_id=?`, [id(reservationId)]);
    });
  }

  #sign<T extends object>(data: T): Signed<T> {
    return { ...data, signature: createHmac('sha256', this.#key).update(JSON.stringify(data)).digest('hex') };
  }
  #verify<T extends object>({ body, key_id }: Pick<AuditRow, 'body' | 'key_id'>): Signed<T> {
    try {
      const key = this.#verifyKeys.get(str(key_id));
      const value = JSON.parse(str(body)), { signature, ...data } = value;
      check(key && typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature) &&
        timingSafeEqual(createHmac('sha256', key).update(JSON.stringify(data)).digest(), Buffer.from(signature, 'hex')) &&
        body.equals(Buffer.from(JSON.stringify(value))));
      return value;
    } catch { throw Error('AUDIT_TAMPERED'); }
  }
  async #append<T extends object>(tx: Tx, h: Head, kind: keyof Facts, key: string, data: T) {
    const count = `${kind}Count` as const, hash = `${kind}ChainDigest` as const;
    const seq = nextSeq(h[count]), entry = this.#sign({ seq, ...data });
    const body = encodeJsonBlob(entry, 8192), chain = nextChain(h[hash], seq, body);
    const table = kind === 'receipt' ? 'receipts' : 'item_exceptions', column = kind === 'receipt' ? 'attempt_id' : 'grant_id';
    await tx.execute(`INSERT INTO ${table} (seq,${column},key_id,body) VALUES (?,?,?,?)`, [seq, id(key), this.#keyId, body]);
    await tx.execute(`UPDATE ledger_heads SET ${kind}_seq=?,${kind}_chain_digest=? WHERE ${globalHead}`, [seq, encodeHexDigest(chain)]);
    h[count] = seq;
    h[hash] = chain;
    return entry;
  }
  #exception(tx: Tx, h: Head, resourceScope: string, input: ExceptionInput) {
    const { grantId, attemptId, effectId, targetDigest, kind, reasonCode, detail } = input;
    check(attemptId && effectId && targetDigest && /^[A-Z0-9_]+$/.test(reasonCode), 'INVALID_EXCEPTION');
    const targetRef = 'R-' + this.#sign({ resourceScope, targetDigest }).signature.slice(0, 20);
    return this.#append(tx, h, 'exception', grantId, { resourceScope, grantId, attemptId, effectId, targetRef, kind, reasonCode, detail });
  }
  async recordException(entry: ExceptionInput) {
    const input = { ...entry };
    return this.#tx(async tx => {
      const g = await lockGrant(tx, input.grantId);
      return this.#exception(tx, await auditHead(tx), g.resourceScope, input);
    });
  }
  async settleAttempt(input: Settlement, exception?: Pick<ExceptionInput, 'kind' | 'reasonCode' | 'detail'>,
    binding?: AttemptBinding): Promise<Receipt> {
    const { attemptId, appliedCount: n, totalCount: total, outcome, evidenceDigest, evidenceSummary } = { ...input };
    const report = exception && { kind: exception.kind, reasonCode: exception.reasonCode, detail: exception.detail };
    return this.#tx(async tx => {
      const { a, g, head } = await lockAttempt(tx, attemptId, binding, true);
      const partial = a.state === 'PARTIAL';
      check(partial || a.state === 'MAY_HAVE_APPLIED', 'INVALID_TRANSITION');
      check(total === a.totalCount && Number.isSafeInteger(n) && n >= a.appliedCount && n <= total &&
        evidenceDigest && evidenceSummary, 'INVALID_SETTLEMENT');
      check((outcome === 'PROVEN_NO_EFFECT' && n === 0 && !partial) || (outcome === 'CONFIRMED' && n === total) ||
        (outcome === 'PARTIAL' && !partial && n > 0 && n < total) ||
        (outcome === 'CLOSED_WITH_REMAINDER' && partial && n < total), 'INVALID_TRANSITION');
      // An accepted remainder is charged conservatively and cannot fund a retry.
      const charge = (outcome === 'CLOSED_WITH_REMAINDER' ? total : n) - a.appliedCount;
      await tx.execute(`UPDATE budget_reservations r JOIN effect_attempts a ON a.reservation_id=r.reservation_id
        SET r.consumed=r.consumed+CAST(? AS UNSIGNED), r.released=r.released+CAST(? AS UNSIGNED),
        a.state=?, a.applied_count=? WHERE a.attempt_id=?`, [String(charge), String(outcome === 'PROVEN_NO_EFFECT' ? total : 0),
        outcome, n, id(a.attemptId)]);
      const h = head ?? await auditHead(tx);
      const receipt = await this.#append(tx, h, 'receipt', a.attemptId, {
        attemptId: a.attemptId, grantId: a.grantId, resourceScope: a.resourceScope, effectId: a.effectId,
        targetDigest: a.targetDigest, reservationId: a.reservationId, fencingEpoch: a.fencingEpoch,
        changeDigest: g.changeDigest, authorizedTargetsDigest: g.authorizedTargetsDigest,
        outcome, appliedCount: n, totalCount: total, evidenceDigest, evidenceSummary });
      if (report || outcome !== 'CONFIRMED') await this.#exception(tx, h, a.resourceScope, { ...a, ...(report ?? {
        kind: outcome === 'PROVEN_NO_EFFECT' ? 'FAILED' : 'PARTIAL', reasonCode: outcome, detail: n + '/' + total }) });
      return receipt;
    });
  }

  async *#rows(tx: Tx, table: 'receipts' | 'item_exceptions' | 'checkpoints', count: number, offset = 0) {
    for (let start = offset + 1; start <= count; start += 256) {
      const end = Math.min(start + 255, count);
      const rows = await tx.query<AuditRow>(`SELECT * FROM ${table} WHERE seq BETWEEN CAST(? AS UNSIGNED)
        AND CAST(? AS UNSIGNED) ORDER BY seq`, [String(start), String(end)]);
      check(rows.length === end - start + 1);
      for (const [i, row] of rows.entries()) {
        check(num(row.seq) === start + i);
        yield row;
      }
    }
  }
  // Verify every signed prefix, retaining only matching facts and one running digest per stream.
  #facts<K extends keyof Facts>(tx: Tx, h: Head, kind: K, include: Filter, anchor?: Anchor) {
    const count = `${kind}Count` as const, hash = `${kind}ChainDigest` as const;
    let verified = anchor?.[count] ?? 0, chain = anchor?.[hash] ?? genesis;
    const rows = this.#rows(tx, kind === 'receipt' ? 'receipts' : 'item_exceptions', h[count], verified);
    const items: Facts[K][] = [];
    return async (to: Anchor | Head = h) => {
      const limit = to[count];
      check(Number.isSafeInteger(limit) && limit >= verified && limit <= h[count]);
      while (verified < limit) {
        const result = await rows.next();
        check(!result.done);
        const row = result.value, item = this.#verify<Facts[K]>(row);
        check(item.seq === ++verified && (kind === 'receipt'
          ? 'outcome' in item && item.outcome && row.attempt_id?.equals(id(item.attemptId))
          : 'kind' in item && item.kind && row.grant_id?.equals(id(item.grantId))));
        chain = nextChain(chain, verified, row.body);
        if (include(item)) items.push(item);
      }
      check(chain === to[hash]);
      return items;
    };
  }
  async latestReceipt(attemptId: string): Promise<Receipt | undefined> {
    const key = id(attemptId);
    return this.#read(async tx => {
      const [row] = await tx.query<AuditRow>('SELECT * FROM receipts WHERE attempt_id=? ORDER BY seq DESC LIMIT 1', [key]);
      if (!row) return;
      check(row.attempt_id && key.equals(row.attempt_id));
      const item = this.#verify<Receipt>(row);
      check(item.outcome && item.seq === num(row.seq) && item.attemptId === attemptId);
      return item;
    });
  }
  async listReceipts(scope?: string) {
    return this.#read(async tx => this.#facts(tx, await auditHead(tx, false), 'receipt', inScope(scope))());
  }
  async listExceptions(scope?: string) {
    return this.#read(async tx => this.#facts(tx, await auditHead(tx, false), 'exception', inScope(scope))());
  }
  async #both(tx: Tx, h: Head, scope?: string, anchor?: Anchor) {
    const include = inScope(scope);
    return { receipts: await this.#facts(tx, h, 'receipt', include, anchor)(),
      exceptions: await this.#facts(tx, h, 'exception', include, anchor)() };
  }
  async readExecutionFacts(resourceScope: string, grantId: string, nowIso?: string) {
    return this.#read(async tx => {
      const g = active(grant(await lookup(tx, 'grant', grantId)), nowIso);
      check(g.resourceScope === resourceScope, 'FROZEN_CHANGE_MISMATCH');
      const [open] = await tx.query(`SELECT COUNT(*) AS n FROM effect_attempts WHERE resource_scope=? AND ${pending}`, [text(resourceScope)]);
      const facts = await this.#both(tx, await auditHead(tx, false), resourceScope);
      return { grant: g, hasPendingReconcile: num(open.n) > 0, ...facts };
    });
  }
  async readFactsSinceCheckpoint(resourceScope?: string) {
    return this.#read(async tx => {
      const scoped = resourceScope !== undefined;
      const [row] = await tx.query(`SELECT *, ${tails}, (SELECT COUNT(*) FROM receipts) AS receipt_size,
        (SELECT COUNT(*) FROM item_exceptions) AS exception_size, EXISTS(SELECT 1 FROM effect_attempts WHERE ${pending}
        ${scoped ? 'AND resource_scope=?' : ''}) AS pending FROM ledger_heads WHERE ${globalHead}`, scoped ? [text(resourceScope)] : []);
      const h = decodeHead(row, true);
      check(num(row.receipt_size) === h.receiptCount && num(row.exception_size) === h.exceptionCount);
      let anchor: Anchor | undefined;
      if (h.sequence) {
        const [latest] = await tx.query<AuditRow>('SELECT * FROM checkpoints WHERE seq=?', [h.sequence]);
        check(latest && sha(latest.body) === h.checkpointDigest);
        anchor = this.#verify<Anchor>(latest);
        check(anchor.sequence === h.sequence);
      }
      checkAnchor(h, anchor);
      return { checkpointSequence: h.sequence, ...await this.#both(tx, h, resourceScope, anchor), hasPendingReconcile: !!num(row.pending) };
    });
  }
  async #history(tx: Tx, include: Filter) {
    const head = await auditHead(tx);
    const [row] = await tx.query(`SELECT ${tails}, (SELECT MAX(seq) FROM checkpoints) AS checkpoint_tail`);
    check(num(row.receipt_tail ?? 0) === head.receiptCount && num(row.exception_tail ?? 0) === head.exceptionCount &&
      num(row.checkpoint_tail ?? 0) === head.sequence);
    const receipts = this.#facts(tx, head, 'receipt', include), exceptions = this.#facts(tx, head, 'exception', include);
    let latest: Checkpoint | undefined;
    for await (const row of this.#rows(tx, 'checkpoints', head.sequence)) {
      const prior = this.#verify<Anchor>(row);
      check(prior.sequence === num(row.seq) && prior.previousCheckpointDigest === (latest?.digest ?? null));
      await receipts(prior);
      await exceptions(prior);
      latest = { ...prior, digest: sha(row.body) };
    }
    check((latest?.digest ?? null) === head.checkpointDigest);
    checkAnchor(head, latest);
    return { head, latest, receipts: await receipts(), exceptions: await exceptions() };
  }
  async #checkpoint(tx: Tx, h: Head): Promise<Checkpoint> {
    const sequence = nextSeq(h.sequence);
    const signed = this.#sign({ sequence, previousCheckpointDigest: h.checkpointDigest,
      receiptCount: h.receiptCount, receiptChainDigest: h.receiptChainDigest,
      exceptionCount: h.exceptionCount, exceptionChainDigest: h.exceptionChainDigest });
    const body = encodeJsonBlob(signed, 1024), hash = sha(body);
    await tx.execute('INSERT INTO checkpoints (seq,key_id,body) VALUES (?,?,?)', [sequence, this.#keyId, body]);
    await tx.execute(`UPDATE ledger_heads SET checkpoint_seq=?,checkpoint_digest=?, checkpoint_receipt_seq=receipt_seq,
      checkpoint_exception_seq=exception_seq WHERE ${globalHead}`, [sequence, encodeHexDigest(hash)]);
    return { ...signed, digest: hash };
  }
  async exportSignedCheckpoint() {
    return this.#tx(async tx => this.#checkpoint(tx, (await this.#history(tx, () => false)).head));
  }

  #coverage(requirement: CoverageRequirement, grantId: string | undefined, receipts: Receipt[],
    unresolved: Attempt[], checkpointDigest: string): ChangeCoverage {
    const { changeDigest, authorizedTargetsDigest, targets, liveVerifiedPriorEffectIds } = requirement;
    const latest = new Map(receipts.map(r => [r.effectId, r]));
    const open = new Set(unresolved.map(a => a.effectId));
    const live = new Set(liveVerifiedPriorEffectIds);
    const signatures: string[] = [];
    let confirmedHere = 0, verifiedPrior = 0, pending = 0, remainder = 0, uncovered = 0;
    for (const { effectId, targetDigest } of targets) {
      const r = latest.get(effectId);
      if (r?.outcome === 'CONFIRMED' && r.appliedCount === r.totalCount && r.targetDigest === targetDigest) {
        if (grantId === undefined || r.grantId === grantId) confirmedHere++;
        else if (live.has(effectId)) verifiedPrior++;
        else { uncovered++; continue; }
        signatures.push(r.signature);
      } else if (r?.outcome === 'CLOSED_WITH_REMAINDER') remainder++;
      else if (open.has(effectId)) pending++;
      else uncovered++;
    }
    const expected = targets.length;
    const complete = pending === 0 && remainder === 0 && uncovered === 0 && confirmedHere + verifiedPrior === expected;
    return this.#sign({ changeDigest, authorizedTargetsDigest, expected, confirmedHere, verifiedPrior, pending,
      remainder, uncovered, complete, evidenceDigest: sha(JSON.stringify(signatures.toSorted())), checkpointDigest });
  }

  async buildAggregateReceipt(resourceScope: string, grantId?: string,
    coverageRequirement?: CoverageRequirement): Promise<AggregateReceipt> {
    const requirement = structuredClone(coverageRequirement);
    if (requirement !== undefined) {
      const { changeDigest, authorizedTargetsDigest, targets } = requirement;
      const valid = (s: string) => typeof s === 'string' && !!s.trim() && Buffer.byteLength(s) <= 64;
      check(valid(changeDigest) && valid(authorizedTargetsDigest) && Array.isArray(targets) && targets.length &&
        targets.every(t => typeof t?.effectId === 'string' && t.effectId.trim() && valid(t.targetDigest)) &&
        new Set(targets.map(t => t.effectId)).size === targets.length, 'INVALID_COVERAGE');
    }
    return this.#tx(async tx => {
      await lockScope(tx, resourceScope, true);
      if (requirement && grantId !== undefined) {
        const g = grant(await lookup(tx, 'grant', grantId));
        check(g.resourceScope === resourceScope && g.changeDigest === requirement.changeDigest &&
          g.authorizedTargetsDigest === requirement.authorizedTargetsDigest, 'FROZEN_CHANGE_MISMATCH');
      }
      const matches = (r: { resourceScope: string; grantId: string }) =>
        r.resourceScope === resourceScope && (grantId === undefined || r.grantId === grantId);
      const [budget] = await tx.query(`SELECT COALESCE(SUM(n),0) AS n FROM (
        SELECT MAX(granted_budget) AS n FROM grants WHERE resource_scope=?${grantId === undefined ? '' : ' AND grant_id=?'}
        GROUP BY authorized_targets_digest) AS ceilings`,
      grantId === undefined ? [text(resourceScope)] : [text(resourceScope), id(grantId)]);
      const scopePending = await pendingAttempts(tx, resourceScope);
      const unresolved = scopePending.filter(matches);
      const { head, latest, receipts: history, exceptions } = await this.#history(tx, r =>
        requirement && 'outcome' in r ? r.resourceScope === resourceScope : matches(r));
      const receipts = requirement ? history.filter(matches) : history;
      // A crash can separate a durable pre-send fact from the exception report.
      const reported = new Set(exceptions.map(e => e.attemptId));
      for (const a of unresolved) {
        if (!reported.has(a.attemptId)) exceptions.push(await this.#exception(tx, head, resourceScope, {
          ...a, kind: 'UNCERTAIN', reasonCode: 'EVIDENCE_PENDING', detail: 'RECONCILE_PENDING',
        }));
      }
      const checkpoint = latest && head.checkpointReceiptCount === head.receiptCount &&
        head.checkpointExceptionCount === head.exceptionCount ? latest : await this.#checkpoint(tx, head);
      const lastFacts = new Map(receipts.map(r => [r.attemptId, r]));
      const confirmed = [...lastFacts.values()].reduce((sum, r) => num(sum + r.appliedCount), 0);
      const pending = unresolved.length;
      return this.#sign({
        resourceScope, expected: num(budget.n), confirmed, pending, settled: pending === 0,
        signedReceipts: { count: receipts.length, confirmed, digest: sha(JSON.stringify(receipts)) },
        exceptions, checkpointDigest: checkpoint.digest, checkpointSignature: checkpoint.signature,
        sequence: checkpoint.sequence,
        ...(requirement ? { coverage: this.#coverage(requirement, grantId, history, scopePending, checkpoint.digest) } : {}),
      });
    });
  }
}

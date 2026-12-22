import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  decodeHexDigest, decodeUtf8, encodeHexDigest, encodeJsonBlob, encodeUtf8, fromMysqlUtcDatetime,
  isDuplicateKey, MAX_TEXT_ID_BYTES, safeNumber, StorageError, toMysqlUtcDatetime,
  type MysqlClient, type MysqlExecutor,
} from '../../storage/src/index.js';
import type {
  AggregateReceipt, Anchor, Attempt, ChangeCoverage, CoverageRequirement, Grant, ItemException, ExceptionInput, Preparation,
  PolicyEpochState, Receipt, Reservation, Settlement, Signed,
} from './types.js';

function requireValid(condition: unknown, code: string): asserts condition {
  if (!condition) throw Error(code);
}
const units = (n: number) => Number.isSafeInteger(n) && n > 0;
const sha = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const GENESIS_CHAIN = sha('detent-chain-v2');
const nextChain = (prevHex: string, seq: number, bodyBytes: Buffer) =>
  sha(prevHex + ':' + seq + ':' + sha(bodyBytes));
const id = (value: string) => encodeUtf8(value, 256);
const text = (value: string) => encodeUtf8(value, MAX_TEXT_ID_BYTES);
const digest = (value: string) => encodeUtf8(value, 64);
const business = (value: string) => encodeUtf8(value, 512);

type Row = Record<string, unknown>;
type StoredGrant = Grant & { revoked: boolean };
type AttemptBinding = { resourceScope: string; grantId: string; reservationId: string };
type Allocation = Preparation & { totalCount: number };
type Checkpoint = Signed<Anchor> & { digest: string };
type AuditTable = 'receipts' | 'item_exceptions' | 'checkpoints';
type FactFilter = (fact: Receipt | ItemException) => boolean;
type AuditHead = {
  receiptCount: number;
  receiptChainDigest: string;
  exceptionCount: number;
  exceptionChainDigest: string;
  sequence: number;
  checkpointDigest: string | null;
  checkpointReceiptCount: number;
  checkpointExceptionCount: number;
};

async function policyState(tx: MysqlExecutor, lockMode: 'none' | 'share' | 'update' = 'share'): Promise<PolicyEpochState> {
  const clause = lockMode === 'update' ? ' FOR UPDATE' : lockMode === 'share' ? ' FOR SHARE' : '';
  const [row] = await tx.query(`SELECT policy_epoch, policy_digest FROM ledger_heads WHERE resource_scope=X''${clause}`);
  return { policyEpoch: safeNumber(row.policy_epoch),
    policyDigest: row.policy_digest === null ? null : decodeHexDigest(row.policy_digest) };
}

function attempt(row: Row): Attempt {
  return {
    attemptId: decodeUtf8(row.attempt_id), reservationId: decodeUtf8(row.reservation_id),
    grantId: decodeUtf8(row.grant_id), resourceScope: decodeUtf8(row.resource_scope),
    fencingEpoch: safeNumber(row.fencing_epoch), effectId: decodeUtf8(row.effect_id),
    targetDigest: decodeUtf8(row.target_digest), state: decodeUtf8(row.state) as Attempt['state'],
    totalCount: safeNumber(row.total_count), appliedCount: safeNumber(row.applied_count),
    stepOrdinal: safeNumber(row.step_ordinal),
    ...(row.dispatched_at != null && { dispatchedAt: fromMysqlUtcDatetime(row.dispatched_at) }),
    ...(row.output_json != null && { verifiedOutput: JSON.parse(decodeUtf8(row.output_json)) }),
    ...(row.output_digest != null && { outputDigest: decodeUtf8(row.output_digest) }),
    ...(row.business_key === null ? {} : { businessKey: decodeUtf8(row.business_key) }),
    ...(row.intent_digest === null ? {} : { intentDigest: decodeUtf8(row.intent_digest) }),
    ...(row.resource_keys_json === null ? {} : { resourceKeys: JSON.parse(decodeUtf8(row.resource_keys_json)) }),
  };
}

function activeGrant(grant: StoredGrant, nowIso = new Date().toISOString()) {
  requireValid(!grant.revoked, 'GRANT_REVOKED');
  requireValid(Date.parse(nowIso) < Date.parse(grant.expiresAt), 'GRANT_EXPIRED');
  return grant;
}

function keysOf(steps: Grant['steps']) {
  if (steps?.some(s => s.resourceKeys !== undefined))
    return [...new Set(steps.flatMap(s => s.resourceKeys ?? []))];
}

function decodeGrant(row: Row, scopeColumn = 'resource_scope'): StoredGrant {
  const policyEpoch = safeNumber(row.policy_epoch);
  const steps: Grant['steps'] = row.steps_json === null ? undefined : JSON.parse(decodeUtf8(row.steps_json));
  const resourceKeys = keysOf(steps);
  return {
    grantId: decodeUtf8(row.grant_id), issueRef: decodeUtf8(row.issue_ref), resourceScope: decodeUtf8(row[scopeColumn]),
    changeDigest: decodeUtf8(row.change_digest), authorizedTargetsDigest: decodeUtf8(row.authorized_targets_digest),
    grantedBudget: safeNumber(row.granted_budget), expiresAt: fromMysqlUtcDatetime(row.expires_at),
    approverId: decodeUtf8(row.approver_id), authorization: decodeUtf8(row.authorization),
    singleUse: !!safeNumber(row.single_use), revoked: !!safeNumber(row.revoked),
    ...(policyEpoch ? { policyEpoch } : {}),
    ...(row.approval_note_ref === null ? {} : { approvalNoteRef: decodeUtf8(row.approval_note_ref) }),
    ...(steps && { steps }), ...(resourceKeys && { resourceKeys }),
  };
}

async function grantById(tx: MysqlExecutor, grantId: string, lock = false): Promise<StoredGrant> {
  const [row] = await tx.query('SELECT * FROM grants WHERE grant_id=?' + (lock ? ' FOR UPDATE' : ''), [id(grantId)]);
  requireValid(row, 'GRANT_NOT_FOUND');
  return decodeGrant(row);
}

function decodeReservation(row: Row, grantColumn = 'grant_id', scopeColumn = 'resource_scope'): Reservation & { reserved: number } {
  const requestedBudget = safeNumber(row.requested_budget);
  const consumed = safeNumber(row.consumed);
  const released = safeNumber(row.released);
  return {
    reservationId: decodeUtf8(row.reservation_id), grantId: decodeUtf8(row[grantColumn]),
    resourceScope: decodeUtf8(row[scopeColumn]), fencingEpoch: safeNumber(row.fencing_epoch),
    state: decodeUtf8(row.state) as Reservation['state'], free: safeNumber(row.free_units),
    requestedBudget, consumed, released, reserved: requestedBudget - consumed - released,
  };
}

async function reservationById(tx: MysqlExecutor, reservationId: string, lock = false): Promise<Reservation & { reserved: number }> {
  const [row] = await tx.query('SELECT * FROM budget_reservations WHERE reservation_id=?' +
    (lock ? ' FOR UPDATE' : ''), [id(reservationId)]);
  requireValid(row, 'RESERVATION_NOT_FOUND');
  return decodeReservation(row);
}

async function pendingAttempts(tx: MysqlExecutor, scope: string) {
  const rows = await tx.query(`SELECT * FROM effect_attempts WHERE resource_scope=?
    AND state IN ('MAY_HAVE_APPLIED','PARTIAL')`, [text(scope)]);
  return rows.map(attempt);
}

// Only the scope head serializes budget and epoch decisions. Hints never authorize a mutation.
async function lockScope(tx: MysqlExecutor, scope: string, create = false) {
  requireValid(scope, 'SCOPE_MISMATCH');
  const key = text(scope);
  const [row] = await tx.query('SELECT fencing_epoch FROM ledger_heads WHERE resource_scope=? FOR UPDATE', [key]);
  if (row) return safeNumber(row.fencing_epoch);
  requireValid(create, 'SCOPE_MISMATCH');
  await tx.execute('INSERT INTO ledger_heads (resource_scope) VALUES (?) ON DUPLICATE KEY UPDATE fencing_epoch=fencing_epoch', [key]);
  const [created] = await tx.query('SELECT fencing_epoch FROM ledger_heads WHERE resource_scope=? FOR UPDATE', [key]);
  return safeNumber(created.fencing_epoch);
}

async function lockGrant(tx: MysqlExecutor, grantId: string) {
  const [hint] = await tx.query('SELECT resource_scope FROM grants WHERE grant_id=?', [id(grantId)]);
  requireValid(hint, 'GRANT_NOT_FOUND');
  const scope = decodeUtf8(hint.resource_scope);
  await lockScope(tx, scope);
  const grant = await grantById(tx, grantId, true);
  requireValid(grant.resourceScope === scope, 'BINDING_MISMATCH');
  return grant;
}

async function lockReservation(tx: MysqlExecutor, hint: Row) {
  const scope = decodeUtf8(hint.resource_scope);
  const epoch = await lockScope(tx, scope);
  const grant = await grantById(tx, decodeUtf8(hint.grant_id), true);
  const reservation = await reservationById(tx, decodeUtf8(hint.reservation_id), true);
  requireValid(grant.resourceScope === scope && reservation.resourceScope === scope &&
    reservation.grantId === grant.grantId && reservation.fencingEpoch === safeNumber(hint.fencing_epoch),
    'BINDING_MISMATCH');
  return { epoch, grant, reservation };
}

async function lockReservationById(tx: MysqlExecutor, reservationId: string) {
  const [hint] = await tx.query(`SELECT resource_scope, grant_id, reservation_id, fencing_epoch
    FROM budget_reservations WHERE reservation_id=?`, [id(reservationId)]);
  requireValid(hint, 'RESERVATION_NOT_FOUND');
  return lockReservation(tx, hint);
}

async function lockAttempt(tx: MysqlExecutor, attemptId: string) {
  const [hint] = await tx.query(`SELECT resource_scope, grant_id, reservation_id, fencing_epoch
    FROM effect_attempts WHERE attempt_id=?`, [id(attemptId)]);
  requireValid(hint, 'ATTEMPT_NOT_FOUND');
  const { epoch, grant, reservation } = await lockReservation(tx, hint);
  const [row] = await tx.query('SELECT * FROM effect_attempts WHERE attempt_id=? FOR UPDATE', [id(attemptId)]);
  requireValid(row, 'ATTEMPT_NOT_FOUND');
  const a = attempt(row);
  requireValid(a.resourceScope === reservation.resourceScope && a.grantId === grant.grantId &&
    a.reservationId === reservation.reservationId && a.fencingEpoch === reservation.fencingEpoch, 'BINDING_MISMATCH');
  return { a, epoch, grant };
}

function decodeAuditHead(row: Row, checkTails: boolean): AuditHead {
  try {
    const receiptCount = safeNumber(row.receipt_seq);
    const exceptionCount = safeNumber(row.exception_seq);
    const sequence = safeNumber(row.checkpoint_seq);
    if (checkTails) requireValid(safeNumber(row.receipt_tail ?? 0) === receiptCount &&
      safeNumber(row.exception_tail ?? 0) === exceptionCount, 'AUDIT_TAMPERED');
    requireValid((receiptCount === 0) === (row.receipt_chain_digest === null) &&
      (exceptionCount === 0) === (row.exception_chain_digest === null) &&
      (sequence === 0) === (row.checkpoint_digest === null), 'AUDIT_TAMPERED');
    return {
      receiptCount, exceptionCount, sequence,
      receiptChainDigest: receiptCount ? decodeHexDigest(row.receipt_chain_digest) : GENESIS_CHAIN,
      exceptionChainDigest: exceptionCount ? decodeHexDigest(row.exception_chain_digest) : GENESIS_CHAIN,
      checkpointDigest: sequence ? decodeHexDigest(row.checkpoint_digest) : null,
      checkpointReceiptCount: safeNumber(row.checkpoint_receipt_seq),
      checkpointExceptionCount: safeNumber(row.checkpoint_exception_seq),
    };
  } catch { throw Error('AUDIT_TAMPERED'); }
}

async function lockReservationFast(tx: MysqlExecutor, scope: string, grantId: string, reservationId: string) {
  if (scope && grantId && reservationId) {
    const [row] = await tx.query(`SELECT STRAIGHT_JOIN h.fencing_epoch AS head_epoch,
      g.grant_id, g.issue_ref, g.resource_scope AS g_scope, g.change_digest, g.authorized_targets_digest,
      g.granted_budget, g.expires_at, g.approver_id, g.authorization, g.single_use, g.revoked,
      g.policy_epoch, g.approval_note_ref, g.steps_json,
      r.reservation_id, r.grant_id AS r_grant_id, r.resource_scope AS r_scope, r.fencing_epoch,
      r.requested_budget, r.free_units, r.consumed, r.released, r.state
      FROM ledger_heads h
      JOIN grants g ON g.resource_scope=h.resource_scope
      JOIN budget_reservations r ON r.grant_id=g.grant_id AND r.resource_scope=g.resource_scope
      WHERE h.resource_scope=? AND g.grant_id=? AND r.reservation_id=? FOR UPDATE`,
    [text(scope), id(grantId), id(reservationId)]);
    if (row) return {
      epoch: safeNumber(row.head_epoch),
      grant: decodeGrant(row, 'g_scope'),
      reservation: decodeReservation(row, 'r_grant_id', 'r_scope'),
    };
  }
  return lockReservationById(tx, reservationId);
}

async function lockAttemptFast(tx: MysqlExecutor, attemptId: string, binding?: AttemptBinding, withAuditHead = false) {
  if (binding?.resourceScope && binding.grantId && binding.reservationId) {
    const [row] = await tx.query(`SELECT STRAIGHT_JOIN h.fencing_epoch AS head_epoch,
      g.grant_id, g.issue_ref, g.resource_scope AS g_scope, g.change_digest, g.authorized_targets_digest,
      g.granted_budget, g.expires_at, g.approver_id, g.authorization, g.single_use, g.revoked,
      g.policy_epoch, g.approval_note_ref, g.steps_json,
      a.dispatched_at, a.output_json, a.output_digest,
      a.step_ordinal, a.business_key, a.intent_digest, a.resource_keys_json,
      a.attempt_id, a.reservation_id, a.resource_scope,
      a.fencing_epoch, a.effect_id, a.target_digest, a.state, a.total_count, a.applied_count
      ${withAuditHead ? ', ah.receipt_seq, ah.exception_seq, ah.checkpoint_seq, ah.receipt_chain_digest, ah.exception_chain_digest, ah.checkpoint_digest, ah.checkpoint_receipt_seq, ah.checkpoint_exception_seq' : ''}
      FROM ledger_heads h
      JOIN grants g ON g.resource_scope=h.resource_scope
      JOIN budget_reservations r ON r.grant_id=g.grant_id AND r.resource_scope=g.resource_scope
      JOIN effect_attempts a ON a.reservation_id=r.reservation_id AND a.grant_id=r.grant_id
        AND a.resource_scope=r.resource_scope AND a.fencing_epoch=r.fencing_epoch
      ${withAuditHead ? "JOIN ledger_heads ah ON ah.resource_scope=X''" : ''}
      WHERE h.resource_scope=? AND g.grant_id=? AND r.reservation_id=? AND a.attempt_id=? FOR UPDATE`,
    [text(binding.resourceScope), id(binding.grantId), id(binding.reservationId), id(attemptId)]);
    if (row) {
      return {
        a: attempt(row), epoch: safeNumber(row.head_epoch), grant: decodeGrant(row, 'g_scope'),
        head: withAuditHead ? decodeAuditHead(row, false) : undefined,
      };
    }
  }
  const locked = await lockAttempt(tx, attemptId);
  return { ...locked, head: undefined };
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
    requireValid(key instanceof Uint8Array && key.length >= 32, 'INVALID_KEY');
    this.#client = client;
    this.#key = Buffer.from(key);
    const active = options.keyId ?? 'v1';
    this.#keyId = encodeUtf8(active, 128);
    this.#verifyKeys.set(active, this.#key);
    for (const [keyId, value] of Object.entries(options.verifyKeys ?? {})) {
      encodeUtf8(keyId, 128);
      requireValid(value instanceof Uint8Array && value.length >= 32, 'INVALID_KEY');
      if (keyId === active) requireValid(this.#key.equals(value), 'INVALID_KEY');
      else this.#verifyKeys.set(keyId, Buffer.from(value));
    }
    this.#ownsClient = options.ownsClient === true;
  }

  async close(): Promise<void> {
    this.#available = false;
    if (this.#ownsClient) await this.#client.close();
  }

  setAvailable(available: boolean) { this.#available = available; }
  assertAvailable() { requireValid(this.#available && !this.#client.closed, 'CLEARINGHOUSE_UNAVAILABLE'); }

  async #transaction<T>(action: (tx: MysqlExecutor) => Promise<T>, readOnly: boolean) {
    this.assertAvailable();
    try {
      return await this.#client.transaction(action, readOnly ? { readOnly: true } : { retries: 5 });
    } catch (error) {
      if (error instanceof StorageError && error.kind === 'UNAVAILABLE') throw Error('CLEARINGHOUSE_UNAVAILABLE');
      throw error;
    }
  }

  #read<T>(action: (tx: MysqlExecutor) => Promise<T>) { return this.#transaction(action, true); }
  #write<T>(action: (tx: MysqlExecutor) => Promise<T>) { return this.#transaction(action, false); }

  currentPolicyEpoch(): Promise<PolicyEpochState> {
    return this.#read(tx => policyState(tx, 'none'));
  }

  async advancePolicyEpoch(expectedPriorEpoch: number, policyDigestHex: string): Promise<PolicyEpochState> {
    requireValid(/^[a-f0-9]{64}$/.test(policyDigestHex), 'INVALID_POLICY_DIGEST');
    return this.#write(async tx => {
      const { policyEpoch } = await policyState(tx, 'update');
      requireValid(policyEpoch === expectedPriorEpoch && units(policyEpoch + 1), 'POLICY_EPOCH_CONFLICT');
      await tx.execute("UPDATE ledger_heads SET policy_epoch=?,policy_digest=? WHERE resource_scope=X''",
        [policyEpoch + 1, encodeHexDigest(policyDigestHex)]);
      return { policyEpoch: policyEpoch + 1, policyDigest: policyDigestHex };
    });
  }

  async issueGrant(input: Grant) {
    const g = structuredClone(input);
    await this.#write(async tx => {
      requireValid(units(g.grantedBudget) && Number.isFinite(Date.parse(g.expiresAt)) &&
        g.grantId && g.issueRef && g.approverId && g.changeDigest && g.authorizedTargetsDigest && g.resourceScope,
        'INVALID_GRANT');
      if (g.steps !== undefined) {
        requireValid(Array.isArray(g.steps) && g.steps.length, 'INVALID_GRANT_STEPS');
        for (const [i, step] of g.steps.entries()) {
          requireValid(step?.stepOrdinal === i && step.effectId?.trim() && step.targetDigest?.trim(), 'INVALID_GRANT_STEPS');
          if (step.resourceKeys !== undefined) requireValid(Array.isArray(step.resourceKeys) &&
            step.resourceKeys.length <= 64 && step.resourceKeys.every((k: unknown) => typeof k === 'string' && k.trim()),
          'INVALID_RESOURCE_KEYS');
          const prior = step.dependsOnStepOrdinal;
          requireValid(prior === undefined || (Number.isInteger(prior) && prior >= 0 && prior < i), 'INVALID_GRANT_STEPS');
        }
      }
      if (g.resourceKeys !== undefined)
        requireValid(JSON.stringify(g.resourceKeys) === JSON.stringify(keysOf(g.steps)), 'INVALID_RESOURCE_KEYS');
      requireValid(g.approvalNoteRef === undefined || g.approvalNoteRef.trim(), 'INVALID_GRANT');
      const note = g.approvalNoteRef === undefined ? null : id(g.approvalNoteRef);
      await lockScope(tx, g.resourceScope, true);
      if (g.policyEpoch !== undefined) {
        requireValid(g.policyEpoch === (await policyState(tx)).policyEpoch, 'STALE_POLICY_EPOCH');
      }
      try {
        await tx.execute(`INSERT INTO grants (grant_id,issue_ref,resource_scope,change_digest,authorized_targets_digest,
          granted_budget,expires_at,approver_id,authorization,single_use,policy_epoch,approval_note_ref,steps_json)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        [id(g.grantId), text(g.issueRef), text(g.resourceScope), digest(g.changeDigest), digest(g.authorizedTargetsDigest),
          g.grantedBudget, toMysqlUtcDatetime(g.expiresAt), encodeUtf8(g.approverId, 8192),
          g.authorization ?? '', Number(g.singleUse ?? false), g.policyEpoch ?? 0, note,
          g.steps ? encodeJsonBlob(g.steps, 16384) : null]);
      } catch (error) {
        if (note && isDuplicateKey(error) &&
          (await tx.query('SELECT 1 FROM grants WHERE approval_note_ref=?', [note])).length)
          throw Error('DUPLICATE_APPROVAL_NOTE');
        throw error;
      }
    });
  }

  async revokeGrant(grantId: string) {
    await this.#write(async tx => {
      await lockGrant(tx, grantId);
      await tx.execute('UPDATE grants SET revoked=1 WHERE grant_id=?', [id(grantId)]);
    });
  }

  async getGrant(grantId: string, nowIso?: string) {
    return this.#read(async tx => activeGrant(await grantById(tx, grantId), nowIso));
  }

  async readExecutionFacts(resourceScope: string, grantId: string, nowIso?: string) {
    return this.#read(async tx => {
      const grant = activeGrant(await grantById(tx, grantId), nowIso);
      requireValid(grant.resourceScope === resourceScope, 'FROZEN_CHANGE_MISMATCH');
      const [open] = await tx.query(`SELECT COUNT(*) AS n FROM effect_attempts WHERE resource_scope=?
        AND state IN ('MAY_HAVE_APPLIED','PARTIAL')`, [text(resourceScope)]);
      const head = await this.#auditHead(tx, false);
      const include: FactFilter = r => r.resourceScope === resourceScope;
      const receipts = await this.#facts<Receipt>(tx, 'receipts', head.receiptCount, head.receiptChainDigest, include).finish();
      const exceptions = await this.#facts<ItemException>(tx, 'item_exceptions', head.exceptionCount,
        head.exceptionChainDigest, include).finish();
      return { grant, hasPendingReconcile: safeNumber(open.n) > 0, receipts, exceptions };
    });
  }

  async listPendingAttempts(resourceScope: string) {
    return this.#read(tx => pendingAttempts(tx, resourceScope));
  }

  async hasPendingReconcile(resourceScope: string) {
    return (await this.listPendingAttempts(resourceScope)).length > 0;
  }

  async getAttempt(attemptId: string): Promise<Attempt | undefined> {
    return this.#read(async tx => {
      const [row] = await tx.query('SELECT * FROM effect_attempts WHERE attempt_id=?', [id(attemptId)]);
      return row ? attempt(row) : undefined;
    });
  }

  async activeAttempt(effectId: string): Promise<Attempt | undefined> {
    return this.#read(async tx => {
      const [row] = await tx.query('SELECT * FROM effect_attempts WHERE active_effect_id=?', [text(effectId)]);
      return row ? attempt(row) : undefined;
    });
  }

  async getReservation(reservationId: string) {
    return this.#read(tx => reservationById(tx, reservationId));
  }

  async reserveAndAcquireEpoch(input: Pick<Reservation, 'reservationId' | 'grantId' | 'resourceScope' | 'requestedBudget'>
    & { nowIso?: string }, initial?: Omit<Preparation, keyof Reservation | 'totalCount'>) {
    const r = { ...input };
    const first = initial && structuredClone(initial);
    return this.#write(async tx => {
      const epoch = await lockScope(tx, r.resourceScope) + 1;
      requireValid(units(epoch), 'FENCING_EPOCH_OVERFLOW');
      const grant = activeGrant(await grantById(tx, r.grantId, true), r.nowIso);
      requireValid(grant.resourceScope === r.resourceScope, 'SCOPE_MISMATCH');
      if (grant.singleUse) {
        const spent = await tx.query('SELECT 1 FROM budget_reservations WHERE grant_id=? LIMIT 1', [id(r.grantId)]);
        requireValid(!spent.length, 'GRANT_SPENT');
      }
      const [used] = await tx.query(`SELECT COALESCE(SUM(requested_budget-released),0) AS n
        FROM budget_reservations JOIN grants USING(grant_id,resource_scope)
        WHERE resource_scope=? AND authorized_targets_digest=?`,
      [text(r.resourceScope), digest(grant.authorizedTargetsDigest)]);
      requireValid(!(await pendingAttempts(tx, r.resourceScope)).length, 'PENDING_RECONCILE');
      requireValid(units(r.requestedBudget) && r.requestedBudget <= grant.grantedBudget - safeNumber(used.n),
        'BUDGET_EXCEEDED');
      await tx.execute('UPDATE ledger_heads SET fencing_epoch=? WHERE resource_scope=?', [epoch, text(r.resourceScope)]);
      await tx.execute(`INSERT INTO budget_reservations
        (reservation_id,grant_id,resource_scope,fencing_epoch,requested_budget,free_units) VALUES (?,?,?,?,?,?)`,
      [id(r.reservationId), id(r.grantId), text(r.resourceScope), epoch, r.requestedBudget, first ? 0 : r.requestedBudget]);
      if (first) {
        requireValid(first.attemptId && first.effectId && first.targetDigest, 'INVALID_ALLOCATION');
        await this.#insert(tx, grant, [{ ...first, grantId: r.grantId, reservationId: r.reservationId,
          resourceScope: r.resourceScope, fencingEpoch: epoch, totalCount: r.requestedBudget }]);
      }
      return epoch;
    });
  }

  async prepareAttempt(input: Preparation) {
    return this.#prepare([input]);
  }

  async prepareAttempts(inputs: readonly Preparation[]) {
    return this.#prepare(inputs);
  }

  async #prepare(inputs: readonly Preparation[]) {
    requireValid(inputs.length >= 1 && inputs.length <= 16, 'INVALID_WINDOW');
    const rows = inputs.map(i => ({ ...structuredClone(i), totalCount: i.totalCount ?? 1 }));
    const [p] = rows;
    let n = 0;
    for (const row of rows) {
      requireValid(row.grantId === p.grantId && row.resourceScope === p.resourceScope &&
        row.reservationId === p.reservationId && row.fencingEpoch === p.fencingEpoch, 'BINDING_MISMATCH');
      requireValid(row.attemptId && row.effectId && row.targetDigest && units(row.totalCount), 'INVALID_ALLOCATION');
      n += row.totalCount;
    }
    await this.#write(async tx => {
      const { epoch, grant, reservation: r } = await lockReservationFast(tx, p.resourceScope, p.grantId, p.reservationId);
      requireValid(r.grantId === p.grantId && r.resourceScope === p.resourceScope, 'BINDING_MISMATCH');
      requireValid(r.fencingEpoch === p.fencingEpoch && epoch === p.fencingEpoch, 'STALE_FENCING_EPOCH');
      activeGrant(grant);
      requireValid(r.state === 'RESERVED' && units(n) && n <= r.free, 'INVALID_ALLOCATION');
      await tx.execute('UPDATE budget_reservations SET free_units=free_units-CAST(? AS UNSIGNED) WHERE reservation_id=?',
        [String(n), id(p.reservationId)]);
      await this.#insert(tx, grant, rows);
    });
  }

  async #insert(tx: MysqlExecutor, grant: Grant, rows: Allocation[]) {
    const holders = new Map<string, string>();
    const businesses = new Map<string, string | undefined>();
    for (const row of rows) {
      const ordinal = row.stepOrdinal ?? 0;
      requireValid(Number.isInteger(ordinal) && ordinal >= 0 && ordinal <= 0xffffffff, 'INVALID_ALLOCATION');
      if (grant.steps) {
        const step = grant.steps[ordinal];
        requireValid(step && step.stepOrdinal === row.stepOrdinal && step.effectId === row.effectId &&
          step.targetDigest === row.targetDigest, 'STEP_MISMATCH');
        if (step.resourceKeys) requireValid(JSON.stringify(step.resourceKeys) === JSON.stringify(row.resourceKeys ?? []),
          'STEP_MISMATCH');
        if (step.dependsOnStepOrdinal !== undefined) {
          const prior = await tx.query(`SELECT 1 FROM effect_attempts WHERE grant_id=? AND step_ordinal=?
            AND state='CONFIRMED' LIMIT 1`, [id(row.grantId), step.dependsOnStepOrdinal]);
          requireValid(prior.length, 'STEP_DEPENDENCY_UNMET');
        }
      }
      if (row.businessKey !== undefined) {
        requireValid(row.businessKey.trim(), 'INVALID_ALLOCATION');
        if (businesses.has(row.businessKey)) {
          requireValid(businesses.get(row.businessKey) === row.intentDigest, 'BUSINESS_KEY_CONFLICT');
          throw Error('DUPLICATE_EFFECT');
        }
        businesses.set(row.businessKey, row.intentDigest);
      }
      if (row.resourceKeys !== undefined) {
        requireValid(Array.isArray(row.resourceKeys), 'INVALID_RESOURCE_KEYS');
        row.resourceKeys = [...new Set(row.resourceKeys.map(key => {
          requireValid(typeof key === 'string' && key.trim(), 'INVALID_RESOURCE_KEYS');
          return key.trim();
        }))].sort();
        requireValid(row.resourceKeys.length <= 64, 'INVALID_RESOURCE_KEYS');
        for (const key of row.resourceKeys) {
          requireValid(!holders.has(key) || holders.get(key) === row.attemptId, 'RESOURCE_KEY_BUSY');
          holders.set(key, row.attemptId);
        }
      }
    }
    if (holders.size) {
      for (const key of [...holders.keys()].sort()) await lockScope(tx, 'rk:' + key, true);
      const open = await tx.query(`SELECT attempt_id,resource_keys_json FROM effect_attempts
        WHERE state IN ('PREPARED','MAY_HAVE_APPLIED','PARTIAL') AND resource_keys_json IS NOT NULL`);
      for (const item of open) {
        const keys: string[] = JSON.parse(decodeUtf8(item.resource_keys_json));
        requireValid(!keys.some(key => holders.has(key) && holders.get(key) !== decodeUtf8(item.attempt_id)),
          'RESOURCE_KEY_BUSY');
      }
    }
    try {
      await tx.execute(`INSERT INTO effect_attempts (attempt_id,reservation_id,grant_id,resource_scope,fencing_epoch,
        effect_id,target_digest,state,total_count,step_ordinal,business_key,intent_digest,resource_keys_json)
        VALUES ${rows.map(() => "(?,?,?,?,?,?,?,'PREPARED',?,?,?,?,?)").join(',')}`,
      rows.flatMap(row => [id(row.attemptId), id(row.reservationId), id(row.grantId), text(row.resourceScope),
        row.fencingEpoch, text(row.effectId), digest(row.targetDigest), row.totalCount, row.stepOrdinal ?? 0,
        row.businessKey === undefined ? null : business(row.businessKey),
        row.intentDigest === undefined ? null : digest(row.intentDigest),
        row.resourceKeys ? encodeJsonBlob(row.resourceKeys, 8192) : null]));
    } catch (error) {
      if (!isDuplicateKey(error)) throw error;
      for (const [key, value] of businesses) {
        const [match] = await tx.query('SELECT intent_digest FROM effect_attempts WHERE active_business_key=?',
          [business(key)]);
        if (match) requireValid((match.intent_digest === null ? undefined : decodeUtf8(match.intent_digest)) === value,
          'BUSINESS_KEY_CONFLICT');
      }
      throw Error('DUPLICATE_EFFECT');
    }
  }

  async releasePreparedAttempts(attemptIds: readonly string[], binding: AttemptBinding) {
    requireValid(attemptIds.length >= 1 && attemptIds.length <= 16, 'INVALID_WINDOW');
    const { resourceScope, grantId, reservationId } = binding;
    const ids = attemptIds.map(id);
    await this.#write(async tx => {
      const { reservation: r } = await lockReservationFast(tx, resourceScope, grantId, reservationId);
      requireValid(r.resourceScope === resourceScope && r.grantId === grantId && r.state === 'RESERVED', 'BINDING_MISMATCH');
      const where = `reservation_id=? AND grant_id=? AND resource_scope=? AND fencing_epoch=?
        AND state='PREPARED' AND attempt_id IN (${ids.map(() => '?').join(',')})`;
      const params = [id(reservationId), id(grantId), text(resourceScope), r.fencingEpoch, ...ids];
      const rows = await tx.query(`SELECT total_count FROM effect_attempts WHERE ${where} FOR UPDATE`, params);
      if (!rows.length) return;
      const n = rows.reduce((sum, row) => safeNumber(sum + safeNumber(row.total_count)), 0);
      const updated = await tx.execute(`UPDATE effect_attempts SET state='ABORTED',reason='WINDOW_RELEASED' WHERE ${where}`, params);
      requireValid(updated.affectedRows === rows.length, 'BINDING_MISMATCH');
      await tx.execute('UPDATE budget_reservations SET free_units=free_units+CAST(? AS UNSIGNED) WHERE reservation_id=?',
        [String(n), id(reservationId)]);
    });
  }

  async markMayHaveApplied(attemptId: string, fencingEpoch: number, binding?: AttemptBinding) {
    await this.#write(async tx => {
      const { a, grant, epoch } = await lockAttemptFast(tx, attemptId, binding, false);
      requireValid(a.fencingEpoch === fencingEpoch && epoch === fencingEpoch, 'STALE_FENCING_EPOCH');
      requireValid(a.state === 'PREPARED', 'INVALID_TRANSITION');
      activeGrant(grant);
      if (grant.policyEpoch !== undefined)
        requireValid(grant.policyEpoch === (await policyState(tx)).policyEpoch, 'STALE_POLICY_EPOCH');
      await tx.execute("UPDATE effect_attempts SET state='MAY_HAVE_APPLIED', dispatched_at=UTC_TIMESTAMP(3) WHERE attempt_id=?", [id(attemptId)]);
    });
  }

  async markAborted(attemptId: string, reason: string) {
    await this.#write(async tx => {
      const { a } = await lockAttempt(tx, attemptId);
      requireValid(a.state === 'PREPARED', 'INVALID_TRANSITION');
      await tx.execute('UPDATE budget_reservations SET released=released+CAST(? AS UNSIGNED) WHERE reservation_id=?',
        [String(a.totalCount), id(a.reservationId)]);
      await tx.execute("UPDATE effect_attempts SET state='ABORTED', reason=? WHERE attempt_id=?", [reason, id(attemptId)]);
      await this.#appendException(tx, await this.#auditHead(tx, true), a.resourceScope,
        { ...a, kind: 'FAILED', reasonCode: 'PRE_SEND_REJECTED', detail: '未发出' });
    });
  }

  async releaseReservation(reservationId: string, options: { onlyIfSettled?: boolean } = {}) {
    await this.#write(async tx => {
      const { reservation } = await lockReservationById(tx, reservationId);
      if (reservation.state === 'RELEASED') return;
      if (options.onlyIfSettled) {
        const open = await tx.query(`SELECT 1 FROM effect_attempts WHERE reservation_id=?
          AND state IN ('PREPARED','MAY_HAVE_APPLIED','PARTIAL') LIMIT 1 FOR UPDATE`, [id(reservationId)]);
        if (open.length) return;
      }
      await tx.execute(`UPDATE budget_reservations SET released=released+free_units,free_units=0,state='RELEASED'
        WHERE reservation_id=?`, [id(reservationId)]);
    });
  }

  #sign<T extends object>(data: T): Signed<T> {
    const signature = createHmac('sha256', this.#key).update(JSON.stringify(data)).digest('hex');
    return { ...data, signature };
  }

  #verifyKey(keyId: Buffer): Buffer {
    let key: Buffer | undefined;
    try { key = this.#verifyKeys.get(decodeUtf8(keyId)); }
    catch { throw Error('AUDIT_TAMPERED'); }
    requireValid(key, 'AUDIT_TAMPERED');
    return key;
  }

  #readSigned<T extends object>(body: Buffer, verifyKey: Buffer): Signed<T> {
    try {
      const value = JSON.parse(decodeUtf8(body));
      const { signature, ...data } = value;
      requireValid(typeof signature === 'string' && /^[a-f0-9]{64}$/.test(signature) &&
        timingSafeEqual(createHmac('sha256', verifyKey).update(JSON.stringify(data)).digest(), Buffer.from(signature, 'hex')) &&
        body.equals(Buffer.from(JSON.stringify(value))), 'AUDIT_TAMPERED');
      return value;
    } catch { throw Error('AUDIT_TAMPERED'); }
  }

  async #auditHead(tx: MysqlExecutor, lock: boolean): Promise<AuditHead> {
    // At READ COMMITTED the tail and head must share a statement snapshot. Later appends
    // cannot change the immutable prefix captured here. Writers hold the global row instead.
    const [row] = await tx.query(lock ? "SELECT * FROM ledger_heads WHERE resource_scope=X'' FOR UPDATE" :
      `SELECT h.*, (SELECT MAX(seq) FROM receipts) AS receipt_tail,
        (SELECT MAX(seq) FROM item_exceptions) AS exception_tail FROM ledger_heads h WHERE resource_scope=X''`);
    return decodeAuditHead(row, !lock);
  }

  async settleAttempt(input: Settlement, exception?: Pick<ExceptionInput, 'kind' | 'reasonCode' | 'detail'>,
    binding?: AttemptBinding): Promise<Receipt> {
    const s = { ...input };
    const output = s.verifiedOutput;
    requireValid(output === undefined && s.outputDigest === undefined ||
      s.outcome === 'CONFIRMED' && output !== null && typeof output === 'object' && !Array.isArray(output) &&
      [Object.prototype, null].includes(Object.getPrototypeOf(output)) && typeof output.toJSON !== 'function' &&
      typeof s.outputDigest === 'string' && /^[a-f0-9]{64}$/.test(s.outputDigest), 'INVALID_SETTLEMENT');
    const outputBlob = output ? encodeJsonBlob(output, 16384) : null;
    const outputDigestBuf = s.outputDigest ? digest(s.outputDigest) : null;
    const report = exception && { kind: exception.kind, reasonCode: exception.reasonCode, detail: exception.detail };
    return this.#write(async tx => {
      const { a, grant, head: lockedHead } = await lockAttemptFast(tx, s.attemptId, binding, true);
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
      await tx.execute(`UPDATE budget_reservations r JOIN effect_attempts a ON a.reservation_id=r.reservation_id
        SET r.consumed=r.consumed+CAST(? AS UNSIGNED), r.released=r.released+CAST(? AS UNSIGNED),
          a.state=?, a.applied_count=?, a.output_json=COALESCE(?, a.output_json),
          a.output_digest=COALESCE(?, a.output_digest) WHERE a.attempt_id=?`,
      [String(charge), String(release), outcome, n, outputBlob, outputDigestBuf, id(a.attemptId)]);
      const head = lockedHead ?? await this.#auditHead(tx, true);
      const seq = head.receiptCount + 1;
      requireValid(units(seq), 'AUDIT_SEQUENCE_OVERFLOW');
      const receipt = this.#sign({
        seq, attemptId: a.attemptId, grantId: a.grantId, resourceScope: a.resourceScope,
        effectId: a.effectId, targetDigest: a.targetDigest, reservationId: a.reservationId,
        fencingEpoch: a.fencingEpoch, changeDigest: grant.changeDigest,
        authorizedTargetsDigest: grant.authorizedTargetsDigest, outcome, appliedCount: n,
        ...(s.outputDigest && { outputDigest: s.outputDigest }),
        totalCount: total, evidenceDigest: s.evidenceDigest, evidenceSummary: s.evidenceSummary,
      });
      const body = encodeJsonBlob(receipt, 8192);
      const chain = nextChain(head.receiptChainDigest, seq, body);
      await tx.execute('INSERT INTO receipts (seq,attempt_id,key_id,body) VALUES (?,?,?,?)',
        [seq, id(a.attemptId), this.#keyId, body]);
      await tx.execute("UPDATE ledger_heads SET receipt_seq=?,receipt_chain_digest=? WHERE resource_scope=X''",
        [seq, encodeHexDigest(chain)]);
      if (report) await this.#appendException(tx, head, a.resourceScope, { ...a, ...report });
      else if (outcome !== 'CONFIRMED') {
        await this.#appendException(tx, head, a.resourceScope, { ...a,
          kind: outcome === 'PROVEN_NO_EFFECT' ? 'FAILED' : 'PARTIAL', reasonCode: outcome, detail: n + '/' + total });
      }
      return receipt;
    });
  }

  async #appendException(tx: MysqlExecutor, head: AuditHead, resourceScope: string, input: ExceptionInput) {
    const { grantId, attemptId, effectId, targetDigest, kind, reasonCode, detail } = input;
    requireValid(attemptId && effectId && targetDigest && /^[A-Z0-9_]+$/.test(reasonCode), 'INVALID_EXCEPTION');
    const targetRef = 'R-' + this.#sign({ resourceScope, targetDigest }).signature.slice(0, 20);
    const seq = head.exceptionCount + 1;
    requireValid(units(seq), 'AUDIT_SEQUENCE_OVERFLOW');
    const entry = this.#sign({ seq, resourceScope, grantId, attemptId, effectId, targetRef, kind, reasonCode, detail });
    const body = encodeJsonBlob(entry, 8192);
    const chain = nextChain(head.exceptionChainDigest, seq, body);
    await tx.execute('INSERT INTO item_exceptions (seq,grant_id,key_id,body) VALUES (?,?,?,?)',
      [seq, id(grantId), this.#keyId, body]);
    await tx.execute("UPDATE ledger_heads SET exception_seq=?,exception_chain_digest=? WHERE resource_scope=X''",
      [seq, encodeHexDigest(chain)]);
    head.exceptionCount = seq;
    head.exceptionChainDigest = chain;
    return entry;
  }

  async recordException(entry: ExceptionInput) {
    const input = { ...entry };
    return this.#write(async tx => {
      const grant = await lockGrant(tx, input.grantId);
      return this.#appendException(tx, await this.#auditHead(tx, true), grant.resourceScope, input);
    });
  }

  async *#rows(tx: MysqlExecutor, table: AuditTable, count: number, offset = 0) {
    const pageSize = 256;
    for (let start = offset + 1; start <= count; start += pageSize) {
      const end = Math.min(start + pageSize - 1, count);
      const rows = await tx.query<{ seq: string; key_id: Buffer; body: Buffer; attempt_id?: Buffer; grant_id?: Buffer }>(
        `SELECT * FROM ${table} WHERE seq BETWEEN CAST(? AS UNSIGNED) AND CAST(? AS UNSIGNED)`,
        [String(start), String(end)]);
      requireValid(rows.length === end - start + 1, 'AUDIT_TAMPERED');
      rows.sort((a, b) => Number(a.seq) - Number(b.seq));
      for (const [index, row] of rows.entries()) {
        const seq = start + index;
        requireValid(safeNumber(row.seq) === seq, 'AUDIT_TAMPERED');
        yield { ...row, seq, verifyKey: this.#verifyKey(row.key_id) };
      }
    }
  }

  // Advance both fact streams to each signed prefix without storing a digest per fact.
  #facts<T extends Receipt | ItemException>(tx: MysqlExecutor, table: 'receipts' | 'item_exceptions',
    count: number, finalDigest: string, include: FactFilter, verified = 0, chain = GENESIS_CHAIN) {
    const rows = this.#rows(tx, table, count, verified);
    const items: T[] = [];
    const advance = async (limit: number, expected: string) => {
      requireValid(Number.isSafeInteger(limit) && limit >= verified && limit <= count, 'AUDIT_TAMPERED');
      while (verified < limit) {
        const result = await rows.next();
        requireValid(!result.done, 'AUDIT_TAMPERED');
        const row = result.value;
        const item = this.#readSigned<T>(row.body, row.verifyKey);
        requireValid(item.seq === row.seq && (table === 'receipts'
          ? 'outcome' in item && item.outcome && row.attempt_id?.equals(id(item.attemptId))
          : 'kind' in item && item.kind && row.grant_id?.equals(id(item.grantId))), 'AUDIT_TAMPERED');
        chain = nextChain(chain, row.seq, row.body);
        verified++;
        if (include(item)) items.push(item);
      }
      requireValid(chain === expected, 'AUDIT_TAMPERED');
      return items;
    };
    return { advance, finish: () => advance(count, finalDigest) };
  }

  async latestReceipt(attemptId: string): Promise<Receipt | undefined> {
    const key = id(attemptId);
    return this.#read(async tx => {
      const [row] = await tx.query<{ key_id: Buffer; body: Buffer; attempt_id: Buffer; seq: string }>(
        'SELECT key_id, body, attempt_id, seq FROM receipts WHERE attempt_id=? ORDER BY seq DESC LIMIT 1', [key]);
      if (!row) return;
      requireValid(key.equals(row.attempt_id), 'AUDIT_TAMPERED');
      const item = this.#readSigned<Receipt>(row.body, this.#verifyKey(row.key_id));
      requireValid(item.outcome && item.seq === safeNumber(row.seq) && item.attemptId === attemptId, 'AUDIT_TAMPERED');
      return item;
    });
  }

  async listReceipts(scope?: string) {
    return this.#read(async tx => {
      const head = await this.#auditHead(tx, false);
      return this.#facts<Receipt>(tx, 'receipts', head.receiptCount, head.receiptChainDigest,
        r => scope === undefined || r.resourceScope === scope).finish();
    });
  }

  async listExceptions(scope?: string) {
    return this.#read(async tx => {
      const head = await this.#auditHead(tx, false);
      return this.#facts<ItemException>(tx, 'item_exceptions', head.exceptionCount, head.exceptionChainDigest,
        r => scope === undefined || r.resourceScope === scope).finish();
    });
  }

  async readFactsSinceCheckpoint(resourceScope?: string) {
    return this.#read(async tx => {
      const scoped = resourceScope !== undefined;
      const [row] = await tx.query(`SELECT h.*, (SELECT MAX(seq) FROM receipts) AS receipt_tail,
        (SELECT MAX(seq) FROM item_exceptions) AS exception_tail,
        (SELECT COUNT(*) FROM receipts) AS receipt_size, (SELECT COUNT(*) FROM item_exceptions) AS exception_size,
        EXISTS(SELECT 1 FROM effect_attempts WHERE state IN ('MAY_HAVE_APPLIED','PARTIAL')
          ${scoped ? 'AND resource_scope=?' : ''}) AS pending
        FROM ledger_heads h WHERE resource_scope=X''`, scoped ? [text(resourceScope)] : []);
      const head = decodeAuditHead(row, true);
      requireValid(safeNumber(row.receipt_size) === head.receiptCount &&
        safeNumber(row.exception_size) === head.exceptionCount, 'AUDIT_TAMPERED');
      let anchor: Anchor | undefined;
      if (head.sequence) {
        const [latest] = await tx.query<{ body: Buffer; key_id: Buffer }>('SELECT * FROM checkpoints WHERE seq=?',
          [head.sequence]);
        requireValid(latest && sha(latest.body) === head.checkpointDigest, 'AUDIT_TAMPERED');
        anchor = this.#readSigned<Anchor>(latest.body, this.#verifyKey(latest.key_id));
        requireValid(anchor.sequence === head.sequence, 'AUDIT_TAMPERED');
      }
      requireValid((anchor?.receiptCount ?? 0) === head.checkpointReceiptCount &&
        (anchor?.exceptionCount ?? 0) === head.checkpointExceptionCount, 'AUDIT_TAMPERED');
      const include: FactFilter = fact => !scoped || fact.resourceScope === resourceScope;
      const receipts = await this.#facts<Receipt>(tx, 'receipts', head.receiptCount, head.receiptChainDigest,
        include, anchor?.receiptCount, anchor?.receiptChainDigest).finish();
      const exceptions = await this.#facts<ItemException>(tx, 'item_exceptions', head.exceptionCount, head.exceptionChainDigest,
        include, anchor?.exceptionCount, anchor?.exceptionChainDigest).finish();
      return { checkpointSequence: head.sequence, receipts, exceptions, hasPendingReconcile: !!safeNumber(row.pending) };
    });
  }

  async #history(tx: MysqlExecutor, include: FactFilter) {
    const head = await this.#auditHead(tx, true);
    const [tails] = await tx.query(`SELECT (SELECT MAX(seq) FROM receipts) AS r,
      (SELECT MAX(seq) FROM item_exceptions) AS e, (SELECT MAX(seq) FROM checkpoints) AS c`);
    requireValid(safeNumber(tails.r ?? 0) === head.receiptCount && safeNumber(tails.e ?? 0) === head.exceptionCount &&
      safeNumber(tails.c ?? 0) === head.sequence, 'AUDIT_TAMPERED');
    const receipts = this.#facts<Receipt>(tx, 'receipts', head.receiptCount, head.receiptChainDigest, include);
    const exceptions = this.#facts<ItemException>(tx, 'item_exceptions', head.exceptionCount, head.exceptionChainDigest, include);
    let latest: Checkpoint | undefined;
    for await (const row of this.#rows(tx, 'checkpoints', head.sequence)) {
      const prior = this.#readSigned<Anchor>(row.body, row.verifyKey);
      requireValid(prior.sequence === row.seq && prior.previousCheckpointDigest === (latest?.digest ?? null),
        'AUDIT_TAMPERED');
      await receipts.advance(prior.receiptCount, prior.receiptChainDigest);
      await exceptions.advance(prior.exceptionCount, prior.exceptionChainDigest);
      latest = { ...prior, digest: sha(row.body) };
    }
    requireValid((latest?.digest ?? null) === head.checkpointDigest &&
      (latest?.receiptCount ?? 0) === head.checkpointReceiptCount &&
      (latest?.exceptionCount ?? 0) === head.checkpointExceptionCount, 'AUDIT_TAMPERED');
    return { head, latest, receipts: await receipts.finish(), exceptions: await exceptions.finish() };
  }

  async #checkpoint(tx: MysqlExecutor, head: AuditHead): Promise<Checkpoint> {
    const sequence = head.sequence + 1;
    requireValid(units(sequence), 'AUDIT_SEQUENCE_OVERFLOW');
    const signed = this.#sign({
      sequence, previousCheckpointDigest: head.checkpointDigest,
      receiptCount: head.receiptCount, receiptChainDigest: head.receiptChainDigest,
      exceptionCount: head.exceptionCount, exceptionChainDigest: head.exceptionChainDigest,
    });
    const body = encodeJsonBlob(signed, 1024);
    const hash = sha(body);
    await tx.execute('INSERT INTO checkpoints (seq,key_id,body) VALUES (?,?,?)', [sequence, this.#keyId, body]);
    await tx.execute(`UPDATE ledger_heads SET checkpoint_seq=?,checkpoint_digest=?,
      checkpoint_receipt_seq=receipt_seq,checkpoint_exception_seq=exception_seq WHERE resource_scope=X''`,
    [sequence, encodeHexDigest(hash)]);
    return { ...signed, digest: hash };
  }

  async exportSignedCheckpoint() {
    return this.#write(async tx => {
      const { head } = await this.#history(tx, () => false);
      return this.#checkpoint(tx, head);
    });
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
      requireValid(valid(changeDigest) && valid(authorizedTargetsDigest) && Array.isArray(targets) && targets.length &&
        targets.every(t => typeof t?.effectId === 'string' && t.effectId.trim() && valid(t.targetDigest)) &&
        new Set(targets.map(t => t.effectId)).size === targets.length, 'INVALID_COVERAGE');
    }
    return this.#write(async tx => {
      await lockScope(tx, resourceScope, true);
      if (requirement && grantId !== undefined) {
        const grant = await grantById(tx, grantId);
        requireValid(grant.resourceScope === resourceScope && grant.changeDigest === requirement.changeDigest &&
          grant.authorizedTargetsDigest === requirement.authorizedTargetsDigest, 'FROZEN_CHANGE_MISMATCH');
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
        if (!reported.has(a.attemptId)) exceptions.push(await this.#appendException(tx, head, resourceScope, {
          ...a, kind: 'UNCERTAIN', reasonCode: 'EVIDENCE_PENDING', detail: '等待独立对账',
        }));
      }
      const checkpoint = latest && head.checkpointReceiptCount === head.receiptCount &&
        head.checkpointExceptionCount === head.exceptionCount ? latest : await this.#checkpoint(tx, head);
      const lastFacts = new Map(receipts.map(r => [r.attemptId, r]));
      const confirmed = [...lastFacts.values()].reduce((sum, r) => safeNumber(sum + r.appliedCount), 0);
      const pending = unresolved.length;
      return this.#sign({
        resourceScope, expected: safeNumber(budget.n), confirmed, pending, settled: pending === 0,
        signedReceipts: { count: receipts.length, confirmed, digest: sha(JSON.stringify(receipts)) },
        exceptions, checkpointDigest: checkpoint.digest, checkpointSignature: checkpoint.signature,
        sequence: checkpoint.sequence,
        ...(requirement ? { coverage: this.#coverage(requirement, grantId, history, scopePending, checkpoint.digest) } : {}),
      });
    });
  }
}

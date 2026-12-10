import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { normalizeLocks, type ConflictLockSpec, type ExecutionRecord } from '../seams/execution.js';

export interface ExecutionReservation {
  hubScope: string;
  sessionId: string;
  approvalId: string;
  toolName: string;
  channel: string;
  providerVersion: string;
  targetEntityRef: string;
  idempotencyKey: string;
  payload: Record<string, unknown>;
  dispatchOwner: string;
  leaseMs: number;
  locks: ConflictLockSpec[];
}

type Terminal = 'SUCCEEDED' | 'FAILED' | 'ABANDONED';
interface Settlement {
  externalRef?: string;
  callbackPending?: boolean;
  logRetries?: number;
}

export interface ExecutionLedger {
  reserveExecution(input: ExecutionReservation): Promise<ExecutionRecord>;
  markAccepted(row: ExecutionRecord, ref: string, url: string, timeoutMs: number): Promise<boolean>;
  settleExecution(row: ExecutionRecord, status: Terminal, summary: string, options?: Settlement): Promise<boolean>;
  markUnconfirmed(row: ExecutionRecord, reason: string): Promise<boolean>;
  abandonExecutionByHuman(sessionId: string, executionId: string, reason: string): Promise<boolean>;
  getExecution(id: string): Promise<ExecutionRecord | null>;
  listSessionExecutions(sessionId: string): Promise<ExecutionRecord[]>;
  listOrphanIntents(graceMs: number, channel?: string): Promise<ExecutionRecord[]>;
  listOverdueAccepted(channel?: string): Promise<ExecutionRecord[]>;
  listUnconfirmed(channel?: string): Promise<ExecutionRecord[]>;
  hasUnconfirmedExecution(sessionId: string): Promise<boolean>;
  hasPendingExecution(sessionId: string): Promise<boolean>;
  claimPollBatch(channel: string): Promise<ExecutionRecord[]>;
  claimLogAttempt(id: string, remaining: number): Promise<boolean>;
  storeJobLog(id: string, output: string): Promise<void>;
  acknowledgeCallback(id: string): Promise<void>;
}

function validDuration(ms: number) {
  if (!Number.isSafeInteger(ms) || ms <= 0) throw Error('Invalid execution duration');
}

const columns = `id, hub_scope AS hubScope, session_id AS sessionId, approval_id AS approvalId, channel,
  provider_version AS providerVersion, target_entity_ref AS targetEntityRef, idempotency_key AS idempotencyKey,
  external_ref AS externalRef, external_url AS externalUrl, status, payload_json AS payload, output_summary AS outputSummary,
  callback_pending AS callbackPending, log_retries_left AS logRetriesLeft, next_poll_at AS nextPollAt,
  dispatch_owner AS dispatchOwner, dispatch_lease_until AS dispatchLeaseUntil, reconcile_deadline_at AS reconcileDeadlineAt,
  settled_reason AS settledReason, created_at AS createdAt, updated_at AS updatedAt, finished_at AS finishedAt`;

export class MySqlExecutionLedger implements ExecutionLedger {
  constructor(private readonly pool: Pool) {}

  private async transaction<T>(work: (cx: PoolConnection) => Promise<T>) {
    const cx = await this.pool.getConnection();
    try {
      // Conflict reads must see the last committer after waiting for a key mutex.
      await cx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await cx.beginTransaction();
      try {
        const result = await work(cx);
        await cx.commit();
        return result;
      } catch (error) {
        await cx.rollback();
        throw error;
      }
    } finally { cx.release(); }
  }

  private async rows(where: string, args: unknown[], cx: Pool | PoolConnection = this.pool) {
    const [rows] = await cx.query<(RowDataPacket & ExecutionRecord)[]>(
      'SELECT ' + columns + ' FROM delivery_executions WHERE ' + where, args);
    return rows.map(row => ({ ...row, payload: typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload,
      callbackPending: Boolean(row.callbackPending) }));
  }

  reserveExecution(input: ExecutionReservation) {
    const locks = normalizeLocks(input.locks);
    validDuration(input.leaseMs);
    if (![input.hubScope,input.channel,input.targetEntityRef,input.idempotencyKey,input.providerVersion].every(x => x.trim()))
      throw Error('Incomplete execution identity');
    return this.transaction(async cx => {
      const [session] = await cx.query<RowDataPacket[]>(`SELECT id FROM issue_sessions
        WHERE id=? AND locked_by_pod=? AND lock_expires_at>NOW(3) AND NOT handed_back AND status<>'DONE' FOR UPDATE`,
      [input.sessionId,input.dispatchOwner]);
      if (!session.length) throw Error('Execution session lease lost');
      const [permit] = await cx.query<RowDataPacket[]>(`SELECT tool_input FROM approval_requests WHERE id=? AND session_id=?
        AND approval_type='TOOL_USE' AND status='APPROVED' AND tool_name=? FOR UPDATE`,[input.approvalId,input.sessionId,input.toolName]);
      const stored = permit[0]?.tool_input;
      const approved = typeof stored === 'string' ? JSON.parse(stored) : stored;
      if (!permit.length || !isDeepStrictEqual(approved, input.payload))
        throw Error('Invalid target write permit');
      for (const {key} of locks) {
        await cx.query('INSERT INTO execution_lock_keys(lock_key) VALUES (?) ON DUPLICATE KEY UPDATE lock_key=lock_key',[key]);
      }
      const [blocked] = await cx.query<RowDataPacket[]>("SELECT id FROM delivery_executions WHERE session_id=? AND status='UNCONFIRMED' LIMIT 1",[input.sessionId]);
      if (blocked.length) throw Error('Unconfirmed execution in this session');
      const modes = new Map(locks.map(lock => [lock.key,lock.mode]));
      const [held] = await cx.query<RowDataPacket[]>('SELECT lock_key, lock_mode FROM execution_locks WHERE lock_key IN (?)',[[...modes.keys()]]);
      if (held.some(lock => lock.lock_mode === 'X' || modes.get(lock.lock_key) === 'X')) throw Error('Execution lock conflict');
      const id = randomUUID();
      const [inserted] = await cx.query<ResultSetHeader>(`INSERT INTO delivery_executions
        (id,hub_scope,session_id,approval_id,channel,provider_version,idempotency_key,target_entity_ref,status,payload_json,dispatch_owner,dispatch_lease_until)
        SELECT ?,?,id,?,?,?,?,?,'INTENT',?,?,LEAST(lock_expires_at,TIMESTAMPADD(MICROSECOND,?,NOW(3))) FROM issue_sessions
        WHERE id=? AND locked_by_pod=? AND lock_expires_at>NOW(3)`,
      [id,input.hubScope,input.approvalId,input.channel,input.providerVersion,input.idempotencyKey,input.targetEntityRef,
        JSON.stringify(input.payload),input.dispatchOwner,input.leaseMs*1000,input.sessionId,input.dispatchOwner]);
      if (!inserted.affectedRows) throw Error('Execution session lease expired');
      await cx.query('INSERT INTO execution_locks(lock_key,execution_id,lock_mode) VALUES ?',[locks.map(lock => [lock.key,id,lock.mode])]);
      return (await this.rows('id=?',[id],cx))[0];
    });
  }

  async getExecution(id: string) { return (await this.rows('id=?',[id]))[0] ?? null; }
  listSessionExecutions(sessionId: string) { return this.rows('session_id=? ORDER BY created_at,id',[sessionId]); }

  private change(row: ExecutionRecord, update: string, args: unknown[], release = false) {
    return this.transaction(async cx => {
      await cx.query('SELECT id FROM issue_sessions WHERE id=? FOR UPDATE',[row.sessionId]);
      const [result] = await cx.query<ResultSetHeader>('UPDATE delivery_executions SET ' + update +
        ' WHERE id=? AND session_id=? AND status=? AND external_ref=? AND reconcile_deadline_at <=> ?', [...args,row.id,row.sessionId,row.status,row.externalRef,row.reconcileDeadlineAt]);
      if (release && result.affectedRows) await cx.query('DELETE FROM execution_locks WHERE execution_id=?',[row.id]);
      return result.affectedRows === 1;
    });
  }
  async markAccepted(row: ExecutionRecord, ref: string, url: string, timeoutMs: number) {
    validDuration(timeoutMs);
    if (!ref || (row.externalRef && row.externalRef !== ref) || !['INTENT','UNCONFIRMED'].includes(row.status)) return false;
    return this.change(row,`status='ACCEPTED',external_ref=?,external_url=?,reconcile_deadline_at=TIMESTAMPADD(MICROSECOND,?,NOW(3)),
      next_poll_at=NOW(3),settled_reason=NULL`,[ref,url,timeoutMs*1000]);
  }
  async settleExecution(row: ExecutionRecord, status: Terminal, summary: string, options: Settlement = {}) {
    if (!['SUCCEEDED','FAILED','ABANDONED'].includes(status) || (row.externalRef && options.externalRef && options.externalRef !== row.externalRef)) return false;
    if (!['INTENT','ACCEPTED','UNCONFIRMED'].includes(row.status) || (status === 'ABANDONED' && row.status !== 'UNCONFIRMED')) return false;
    return this.change(row,`status=?,output_summary=?,settled_reason=?,external_ref=COALESCE(?,external_ref),
      finished_at=NOW(3),callback_pending=?,log_retries_left=?,next_poll_at=NOW(3)`,
    [status,summary,status === 'ABANDONED' ? summary : null,options.externalRef ?? null,!!options.callbackPending,options.logRetries ?? 0],true);
  }
  async markUnconfirmed(row: ExecutionRecord, reason: string) {
    if (!['INTENT','ACCEPTED'].includes(row.status)) return false;
    return this.change(row,"status='UNCONFIRMED',output_summary=?",[reason]);
  }
  async abandonExecutionByHuman(sessionId: string, executionId: string, reason: string) {
    if (!reason.trim()) throw Error('Execution settlement requires an audit reason');
    const row = await this.getExecution(executionId);
    return !!row && row.sessionId === sessionId && row.status === 'UNCONFIRMED' && this.settleExecution(row,'ABANDONED',reason);
  }
  private listStatus(where: string, args: unknown[], channel?: string) {
    return this.rows(where + (channel ? ' AND channel=?' : '') + ' ORDER BY created_at,id', channel ? [...args,channel] : args);
  }
  listOrphanIntents(graceMs: number, channel?: string) {
    if (!Number.isSafeInteger(graceMs) || graceMs < 0) throw Error('Invalid orphan grace period');
    return this.listStatus("status='INTENT' AND dispatch_lease_until<=TIMESTAMPADD(MICROSECOND,?,NOW(3))",[-1000*graceMs],channel);
  }
  listOverdueAccepted(channel?: string) { return this.listStatus("status='ACCEPTED' AND reconcile_deadline_at<=NOW(3)",[],channel); }
  listUnconfirmed(channel?: string) { return this.listStatus("status='UNCONFIRMED'",[],channel); }
  private async hasStatus(sessionId: string, statuses: string[]) {
    const [rows] = await this.pool.query<RowDataPacket[]>('SELECT id FROM delivery_executions WHERE session_id=? AND status IN (?) LIMIT 1',[sessionId,statuses]);
    return rows.length > 0;
  }
  hasUnconfirmedExecution(sessionId: string) { return this.hasStatus(sessionId,['UNCONFIRMED']); }
  hasPendingExecution(sessionId: string) { return this.hasStatus(sessionId,['INTENT','ACCEPTED','UNCONFIRMED']); }
  claimPollBatch(channel: string) {
    return this.transaction(async cx => {
      const due = await this.rows('needs_poll=1 AND channel=? AND next_poll_at<=NOW(3) ORDER BY next_poll_at,id LIMIT 50 FOR UPDATE SKIP LOCKED',[channel],cx);
      if (due.length) await cx.query(`UPDATE delivery_executions SET next_poll_at=TIMESTAMPADD(SECOND,
        IF(created_at>NOW()-INTERVAL 15 SECOND,2,LEAST(120,5+5*TIMESTAMPDIFF(MINUTE,created_at,NOW()))),NOW(3)) WHERE id IN (?)`,[due.map(row => row.id)]);
      return due;
    });
  }
  async claimLogAttempt(id: string, remaining: number) {
    const [result] = await this.pool.query<ResultSetHeader>('UPDATE delivery_executions SET log_retries_left=log_retries_left-1 WHERE id=? AND log_retries_left=? AND log_retries_left>0',[id,remaining]);
    return result.affectedRows === 1;
  }
  async storeJobLog(id: string, output: string) {
    await this.pool.query('UPDATE delivery_executions SET output_summary=?,log_retries_left=0 WHERE id=?',[output,id]);
  }
  async acknowledgeCallback(id: string) {
    await this.pool.query('UPDATE delivery_executions SET callback_pending=0 WHERE id=?',[id]);
  }
}

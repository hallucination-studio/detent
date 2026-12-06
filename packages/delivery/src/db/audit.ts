import { randomUUID } from 'node:crypto';
import { escapeMarkdownCell } from '@detent/core';
import type { Pool, PoolConnection, ResultSetHeader, RowDataPacket } from 'mysql2/promise';
import { z } from 'zod';
import type { DeliveryExecutionRecord, DeliveryExecutionTracker } from '../jumpserver/tools.js';

export interface DeliveryExecutionRow extends DeliveryExecutionRecord {
  id: string;
  outputSummary: string | null;
  createdAt: Date;
  finishedAt: Date | null;
  callbackPending?: boolean;
  logRetriesLeft?: number;
}

export interface DeliveryAuditRepository extends DeliveryExecutionTracker {
  hasDeploymentInspection(sessionId: string, environment: string, finishedAt: Date, assets: readonly string[]): Promise<boolean>;
  acknowledgeCallback(sessionId: string, jobId: string): Promise<void>;
  listPendingExecutions(): Promise<DeliveryExecutionRow[]>;
  claimLogAttempt(row: DeliveryExecutionRow): Promise<boolean>;
  storeJobLog(id: string, output: string): Promise<void>;
  completeExecution(sessionId: string, jobId: string, status: 'SUCCESS' | 'FAILED', outputSummary: string, logPending?: boolean): Promise<boolean>;
  listSessionExecutions(sessionId: string): Promise<DeliveryExecutionRow[]>;
}

type Status = DeliveryExecutionRecord['status'];
type SqlRow = RowDataPacket & Omit<DeliveryExecutionRow, 'targetAssets'> & { targetAssets: string | string[] };
const isTerminal = (status: Status) => status === 'SUCCESS' || status === 'FAILED';
const assetList = z.array(z.string());

export class MySqlDeliveryAuditRepository implements DeliveryAuditRepository {
  private pool?: Pool;

  async init(pool: Pool): Promise<void> {
    await pool.query(`CREATE TABLE IF NOT EXISTS delivery_executions (
      id CHAR(36) PRIMARY KEY, session_id CHAR(36) NOT NULL, mr_id CHAR(36) NULL, approval_id CHAR(36) NOT NULL,
      agent_profile VARCHAR(64) NOT NULL, jumpserver_job_id VARCHAR(128) NOT NULL, jumpserver_job_url VARCHAR(512) NOT NULL,
      playbook_path VARCHAR(255) NOT NULL, commit_sha VARCHAR(64) NOT NULL, target_assets JSON NOT NULL,
      status VARCHAR(32) NOT NULL, output_summary MEDIUMTEXT, callback_pending BOOLEAN NOT NULL DEFAULT FALSE,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), finished_at DATETIME(3),
      FOREIGN KEY (session_id) REFERENCES issue_sessions(id),
      FOREIGN KEY (mr_id) REFERENCES session_merge_requests(id),
      FOREIGN KEY (approval_id) REFERENCES approval_requests(id),
      UNIQUE (session_id, jumpserver_job_id), INDEX (session_id, created_at), INDEX pending_executions (status, created_at), INDEX pending_callbacks (callback_pending, created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
    // CREATE TABLE IF NOT EXISTS does not add the scan index to existing installations.
    const [indexes] = await pool.query<RowDataPacket[]>("SHOW INDEX FROM delivery_executions WHERE Key_name='pending_executions'");
    if (!indexes.length) {
      try {
        await pool.query('ALTER TABLE delivery_executions ADD INDEX pending_executions (status, created_at)');
      } catch (error) {
        // Concurrent pod startup can create the same index after SHOW INDEX.
        if (!(error instanceof Error && 'code' in error && error.code === 'ER_DUP_KEYNAME')) throw error;
      }
    }
    const [columns] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM delivery_executions LIKE 'callback_pending'");
    if (!columns.length) {
      try {
        await pool.query('ALTER TABLE delivery_executions ADD callback_pending BOOLEAN NOT NULL DEFAULT FALSE, ADD INDEX pending_callbacks (callback_pending, created_at)');
      } catch (error) {
        if (!(error instanceof Error && 'code' in error && error.code === 'ER_DUP_FIELDNAME')) throw error;
      }
    }
    const [mrColumn] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM delivery_executions LIKE 'mr_id'");
    if (mrColumn[0]?.Null === 'NO') await pool.query('ALTER TABLE delivery_executions MODIFY mr_id CHAR(36) NULL');
    const [cursor] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM delivery_executions LIKE 'next_poll_at'");
    if (!cursor.length) {
      try { await pool.query('ALTER TABLE delivery_executions ADD next_poll_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), ADD INDEX due_executions(next_poll_at,status)'); }
      catch (error) { if ((error as { code?: string }).code !== 'ER_DUP_FIELDNAME') throw error; }
    }
    const [retry] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM delivery_executions LIKE 'log_retries_left'");
    if (!retry.length) {
      try { await pool.query('ALTER TABLE delivery_executions ADD log_retries_left TINYINT UNSIGNED NOT NULL DEFAULT 0'); }
      catch (error) { if ((error as { code?: string }).code !== 'ER_DUP_FIELDNAME') throw error; }
    }
    const [poll] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM delivery_executions LIKE 'needs_poll'");
    if (!poll.length) {
      try { await pool.query(`ALTER TABLE delivery_executions ADD needs_poll BOOLEAN AS
        (status IN ('PENDING','RUNNING') OR callback_pending OR log_retries_left>0) VIRTUAL,
        ADD INDEX pending_due(needs_poll,next_poll_at,id)`); }
      catch (error) { if ((error as { code?: string }).code !== 'ER_DUP_FIELDNAME') throw error; }
    }
    const [unique] = await pool.query<RowDataPacket[]>("SHOW INDEX FROM delivery_executions WHERE Key_name='one_execution_per_approval'");
    if (!unique.length) {
      try { await pool.query('ALTER TABLE delivery_executions ADD UNIQUE INDEX one_execution_per_approval(approval_id)'); }
      catch (error) { if ((error as { code?: string }).code !== 'ER_DUP_KEYNAME') throw error; }
    }
    await pool.query(`CREATE TABLE IF NOT EXISTS delivery_inspections (
      id CHAR(36) PRIMARY KEY, session_id CHAR(36) NOT NULL, environment VARCHAR(64), target_assets JSON NOT NULL,
      started_at DATETIME(3) NOT NULL, finished_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      FOREIGN KEY (session_id) REFERENCES issue_sessions(id), INDEX (session_id, finished_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin`);
    this.pool = pool;
  }

  private get db(): Pool {
    if (!this.pool) throw Error('Delivery audit repository has not been initialized');
    return this.pool;
  }

  async recordInspection(sessionId: string, environment: string | undefined, assets: string[], startedAt: Date) {
    await this.db.execute('INSERT INTO delivery_inspections (id, session_id, environment, target_assets, started_at) VALUES (?,?,?,?,?)',
      [randomUUID(), sessionId, environment ?? null, JSON.stringify(assets), startedAt]);
  }

  async hasDeploymentInspection(sessionId: string, environment: string, finishedAt: Date, assets: readonly string[]) {
    if (!assets.length) return false;
    const [rows] = await this.db.execute<RowDataPacket[]>(`SELECT id FROM delivery_inspections
      WHERE session_id=? AND (environment IS NULL OR environment=?) AND started_at>=?
        AND JSON_CONTAINS(target_assets, ?) LIMIT 1`, [sessionId, environment, finishedAt, JSON.stringify(assets)]);
    return rows.length > 0;
  }

  async recordExecution(r: DeliveryExecutionRecord) {
    await this.db.execute(`INSERT INTO delivery_executions
      (id, session_id, mr_id, approval_id, agent_profile, jumpserver_job_id, jumpserver_job_url,
       playbook_path, commit_sha, target_assets, status, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, IF(?, NOW(3), NULL))`,
    [randomUUID(), r.sessionId, r.mrId, r.approvalId, r.agentProfile, r.jumpserverJobId, r.jumpserverJobUrl,
      r.playbookPath, r.commitSha, JSON.stringify(r.targetAssets), r.status, isTerminal(r.status)]);
  }

  async confirmSubmission(sessionId: string, approvalId: string, job: { jobId: string; jobUrl: string; status: string }) {
    const status = z.enum(['PENDING','RUNNING','SUCCESS','FAILED']).parse(job.status);
    const terminal = isTerminal(status);
    const [result] = await this.db.execute<ResultSetHeader>(`UPDATE delivery_executions SET jumpserver_job_id=?,jumpserver_job_url=?,
      status=?,finished_at=IF(?,NOW(3),NULL),callback_pending=?,log_retries_left=?,next_poll_at=NOW(3)
      WHERE session_id=? AND approval_id=? AND status='UNCONFIRMED'`,
    [job.jobId, job.jobUrl, status, terminal, terminal, terminal ? 3 : 0, sessionId, approvalId]);
    if (!result.affectedRows) throw Error('提交审计行已变更');
  }

  async hasSessionJob(sessionId: string, jobId: string) {
    const [rows] = await this.db.execute<RowDataPacket[]>(
      "SELECT 1 FROM delivery_executions WHERE session_id=? AND jumpserver_job_id=? AND jumpserver_job_url <> ''", [sessionId, jobId],
    );
    return rows.length > 0;
  }

  async updateExecutionResult(sessionId: string, jobId: string, status: Status, outputSummary: string) {
    // Preserve the first completion time and ignore out-of-order poll responses.
    await this.db.execute(`UPDATE delivery_executions SET status=?, output_summary=?,
      finished_at=IF(?, COALESCE(finished_at, NOW(3)), finished_at)
      WHERE session_id=? AND jumpserver_job_id=?
        AND (status IN ('PENDING', 'UNCONFIRMED') OR (status='RUNNING' AND ? <> 'PENDING') OR status=?)`,
    [status, outputSummary, isTerminal(status), sessionId, jobId, status, status]);
  }

  async completeExecution(sessionId: string, jobId: string, status: 'SUCCESS' | 'FAILED', outputSummary: string, logPending = false) {
    const [result] = await this.db.execute<ResultSetHeader>(`UPDATE delivery_executions SET status=?, output_summary=?,
      callback_pending=TRUE, log_retries_left=?, finished_at=COALESCE(finished_at, NOW(3)) WHERE session_id=? AND jumpserver_job_id=? AND status IN ('PENDING', 'RUNNING')`,
    [status, outputSummary, logPending ? 3 : 0, sessionId, jobId]);
    return result.affectedRows > 0;
  }

  async claimLogAttempt(row: DeliveryExecutionRow) {
    if (!row.logRetriesLeft) return false;
    const [result] = await this.db.execute<ResultSetHeader>(`UPDATE delivery_executions SET log_retries_left=log_retries_left-1
      WHERE id=? AND log_retries_left=? AND log_retries_left>0`, [row.id, row.logRetriesLeft]);
    return result.affectedRows > 0;
  }
  async storeJobLog(id: string, output: string) {
    await this.db.execute('UPDATE delivery_executions SET output_summary=?,log_retries_left=0 WHERE id=?', [output,id]);
  }
  async acknowledgeCallback(sessionId: string, jobId: string) {
    await this.db.execute('UPDATE delivery_executions SET callback_pending=FALSE WHERE session_id=? AND jumpserver_job_id=? AND callback_pending=TRUE', [sessionId, jobId]);
  }

  async listPendingExecutions() {
    const cx = await this.db.getConnection();
    try {
      await cx.beginTransaction();
      const due = await this.listExecutions("WHERE needs_poll=TRUE AND next_poll_at<=NOW(3) ORDER BY next_poll_at,id LIMIT 50 FOR UPDATE SKIP LOCKED", [], cx);
      if (due.length) await cx.query('UPDATE delivery_executions SET next_poll_at=TIMESTAMPADD(SECOND,LEAST(120,5+TIMESTAMPDIFF(MINUTE,created_at,NOW(3))),NOW(3)) WHERE id IN (?)', [due.map(row => row.id)]);
      await cx.commit();
      return due;
    } catch (error) { await cx.rollback(); throw error; }
    finally { cx.release(); }
  }

  listSessionExecutions(sessionId: string) {
    return this.listExecutions('WHERE session_id=? ORDER BY created_at ASC, id ASC', [sessionId]);
  }

  private async listExecutions(clause: string, params: string[], db: Pool | PoolConnection = this.db): Promise<DeliveryExecutionRow[]> {
    const [rows] = await db.execute<SqlRow[]>(`SELECT id, session_id AS sessionId, mr_id AS mrId,
      approval_id AS approvalId, agent_profile AS agentProfile, jumpserver_job_id AS jumpserverJobId,
      jumpserver_job_url AS jumpserverJobUrl, playbook_path AS playbookPath, commit_sha AS commitSha,
      target_assets AS targetAssets, callback_pending AS callbackPending, log_retries_left AS logRetriesLeft, status, output_summary AS outputSummary, created_at AS createdAt,
      finished_at AS finishedAt FROM delivery_executions ${clause}`, params);
    return rows.map(row => ({
      ...row, targetAssets: assetList.parse(typeof row.targetAssets === 'string' ? JSON.parse(row.targetAssets) : row.targetAssets),
    }));
  }
}

export function formatDeliveryExecutionsStatus(rows: DeliveryExecutionRow[]): string | null {
  if (!rows.length) return null;
  return ['### 交付执行记录', ...rows.map(r =>
    `- ${r.agentProfile} · ${escapeMarkdownCell(r.playbookPath, 'code')}${r.commitSha ? ' @ \`' + r.commitSha.slice(0, 8) + '\`' : ''} · ${r.status === 'UNCONFIRMED' ? '结果待核对，请查验目标主机和堡垒机记录' : r.status}${r.jumpserverJobUrl ? ' · [JumpServer](<' + r.jumpserverJobUrl + '>)' : ''} · 审批单 \`${r.approvalId}\``,
  )].join('\n');
}

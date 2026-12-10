import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';
import type { AppConfig } from '../config.js';

export function createMySqlPool(config: AppConfig) {
  const pool = mysql.createPool({
    host: config.mysqlHost,
    port: config.mysqlPort,
    user: config.mysqlUser,
    password: config.mysqlPassword,
    database: config.mysqlDatabase,
    connectionLimit: config.mysqlConnectionLimit,
    charset: 'utf8mb4',
    timezone: 'Z',
  });
  pool.on('connection', connection => connection.query("SET SESSION time_zone = '+00:00'"));
  return pool;
}

const timestamps = `created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)`;
const sessionFK = 'session_id CHAR(36) NOT NULL, FOREIGN KEY (session_id) REFERENCES issue_sessions(id)';
const sessionKey = 'UNIQUE KEY session_resource(hub_project_id, hub_issue_iid)';

export async function initMySqlSchema(pool: Pool) {
  const cx = await pool.getConnection();
  try {
    const [rows] = await cx.query<RowDataPacket[]>("SELECT GET_LOCK(SHA2(CONCAT(DATABASE(),'/detent-schema'),256),60) AS acquired");
    if (!rows[0].acquired) throw Error('Concurrent Detent schema migration timed out');
    try { await createTables(cx); }
    finally { await cx.query("SELECT RELEASE_LOCK(SHA2(CONCAT(DATABASE(),'/detent-schema'),256))"); }
  } finally { cx.release(); }
}

async function createTables(pool: PoolConnection) {
  const tables = [
    `webhook_events (event_id CHAR(64) PRIMARY KEY, arrival BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE, queue_key VARCHAR(255) NOT NULL,
      payload JSON NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'PENDING', attempts INT NOT NULL DEFAULT 0,
      next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), lease_until DATETIME(3), lease_owner CHAR(36),
      ${timestamps}, INDEX(lease_owner), INDEX(status,next_attempt_at), INDEX(status,lease_until), INDEX(queue_key,status,created_at))`,
    `issue_sessions (id CHAR(36) PRIMARY KEY, hub_project_id BIGINT NOT NULL, hub_issue_iid BIGINT NOT NULL,
      issue_title VARCHAR(512) NOT NULL, source_key VARCHAR(255), INDEX(source_key), reset_at DATETIME(3), continuation_speaker_id BIGINT, agent_session_id VARCHAR(128), last_message_seq INT NOT NULL DEFAULT 0,
      status VARCHAR(32) NOT NULL DEFAULT 'CODING',
      permission_mode VARCHAR(32) NOT NULL DEFAULT 'default', approval_mode VARCHAR(16) NOT NULL DEFAULT 'auto', active_note_id BIGINT,
      stop_requested BOOLEAN NOT NULL DEFAULT FALSE, plan_stop_owner VARCHAR(192), handed_back BOOLEAN NOT NULL DEFAULT FALSE,
      locked_by_pod VARCHAR(192), lock_expires_at DATETIME(3), ${timestamps}, recovery_attempts INT NOT NULL DEFAULT 0, ${sessionKey})`,
    `session_inbox (id BIGINT AUTO_INCREMENT PRIMARY KEY, session_id CHAR(36), FOREIGN KEY (session_id) REFERENCES issue_sessions(id),
      event_id VARCHAR(64) NOT NULL, source_kind VARCHAR(32) NOT NULL, continues_turn BOOLEAN NOT NULL DEFAULT FALSE,
      sender_username VARCHAR(128), sender_id BIGINT, discussion_id VARCHAR(128), content MEDIUMTEXT NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'PENDING', created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      consumed_at DATETIME(3), claimed_by VARCHAR(192), UNIQUE(session_id, event_id), INDEX(session_id, status, id))`,
    `session_messages (id BIGINT AUTO_INCREMENT PRIMARY KEY, ${sessionFK}, seq INT NOT NULL,
      message_uuid VARCHAR(64), message_type VARCHAR(64) NOT NULL, raw_json_line MEDIUMTEXT NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), UNIQUE(session_id, seq))`,
    `session_worktrees (id CHAR(36) PRIMARY KEY, ${sessionFK}, target_project_id BIGINT NOT NULL,
      target_project_path VARCHAR(255) NOT NULL, repo_http_url VARCHAR(1024) NOT NULL,
      directory_name VARCHAR(255) NOT NULL, branch_name VARCHAR(255) NOT NULL, base_branch VARCHAR(255) NOT NULL,
      last_commit_sha VARCHAR(64), uncommitted_diff LONGTEXT, archive_after_lease BOOLEAN NOT NULL DEFAULT FALSE, status VARCHAR(32) NOT NULL, ${timestamps},
      UNIQUE(session_id, target_project_id, branch_name), UNIQUE(session_id, directory_name))`,
    `session_merge_requests (id CHAR(36) PRIMARY KEY, ${sessionFK}, worktree_id CHAR(36),
      FOREIGN KEY(worktree_id) REFERENCES session_worktrees(id), target_project_id BIGINT NOT NULL,
      target_project_path VARCHAR(255) NOT NULL, mr_iid BIGINT NOT NULL, mr_title VARCHAR(512) NOT NULL,
      mr_web_url VARCHAR(1024) NOT NULL, source_branch VARCHAR(255) NOT NULL, target_branch VARCHAR(255) NOT NULL,
      mr_state VARCHAR(32) NOT NULL, merge_commit_sha VARCHAR(64), merged_by VARCHAR(128), merged_at DATETIME(3),
      latest_pipeline_id BIGINT, latest_pipeline_status VARCHAR(64), ${timestamps},
      UNIQUE(session_id, target_project_id, mr_iid), INDEX(target_project_id, source_branch), INDEX(target_project_id, mr_iid))`,
    `session_watches (id CHAR(36) PRIMARY KEY, ${sessionFK}, group_id CHAR(36), wait_mode VARCHAR(16) NOT NULL DEFAULT 'any',
      watch_kind VARCHAR(32) NOT NULL, target_project_id BIGINT NOT NULL, resource_iid BIGINT, ref_name VARCHAR(255),
      target_states JSON NOT NULL, reason VARCHAR(512) NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'PENDING',
      result_summary MEDIUMTEXT, next_check_at DATETIME(3), expires_at DATETIME(3),
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), resolved_at DATETIME(3),
      INDEX idx_watch_match(target_project_id, watch_kind, status), INDEX idx_watch_session(session_id, status),
      INDEX idx_watch_group(group_id, status), INDEX idx_watch_reconcile(status, next_check_at),
      INDEX idx_watch_expires(status, expires_at, id))`,
    `approval_requests (id CHAR(36) PRIMARY KEY, ${sessionFK}, approval_type VARCHAR(32) NOT NULL,
      is_prod BOOLEAN NOT NULL DEFAULT FALSE, gitlab_note_id BIGINT, tool_name VARCHAR(128) NOT NULL, remote_tool_name TEXT, tool_input JSON NOT NULL,
      status VARCHAR(32) NOT NULL DEFAULT 'PENDING', decided_by VARCHAR(128), decided_by_id BIGINT, decision_comment TEXT, remote_server_url TEXT,
      dispatch_state VARCHAR(16), INDEX(dispatch_state,session_id),
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), decided_at DATETIME(3),
      INDEX(session_id, status, created_at), INDEX(gitlab_note_id))`,
    `delivery_executions (id CHAR(36) PRIMARY KEY, hub_scope VARCHAR(128) NOT NULL, ${sessionFK},
      approval_id CHAR(36) NOT NULL, FOREIGN KEY (approval_id) REFERENCES approval_requests(id),
      UNIQUE KEY one_execution_per_approval (approval_id), channel VARCHAR(64) NOT NULL, provider_version VARCHAR(64) NOT NULL,
      idempotency_key VARCHAR(128) NOT NULL, UNIQUE KEY uniq_channel_idempotency (hub_scope,channel,idempotency_key),
      target_entity_ref VARCHAR(255) NOT NULL, external_ref VARCHAR(255) NOT NULL DEFAULT '', external_url VARCHAR(512) NOT NULL DEFAULT '',
      status ENUM('INTENT','ACCEPTED','SUCCEEDED','FAILED','UNCONFIRMED','ABANDONED') NOT NULL, payload_json JSON NOT NULL,
      output_summary MEDIUMTEXT, callback_pending BOOLEAN NOT NULL DEFAULT FALSE, log_retries_left TINYINT UNSIGNED NOT NULL DEFAULT 0,
      next_poll_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      needs_poll BOOLEAN AS (status='ACCEPTED' OR callback_pending OR log_retries_left>0) VIRTUAL,
      dispatch_owner VARCHAR(192), dispatch_lease_until DATETIME(3), reconcile_deadline_at DATETIME(3),
      settled_reason VARCHAR(255), ${timestamps}, finished_at DATETIME(3),
      INDEX idx_exec_session_status(session_id,status), INDEX idx_exec_orphan_lease(status,dispatch_lease_until),
      INDEX idx_exec_reconcile_deadline(status,reconcile_deadline_at), INDEX idx_exec_pending_due(needs_poll,next_poll_at,id))`,
    `execution_lock_keys (lock_key VARCHAR(255) PRIMARY KEY)`,
    `execution_locks (lock_key VARCHAR(255) NOT NULL, execution_id CHAR(36) NOT NULL, lock_mode ENUM('X','IS') NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), PRIMARY KEY(lock_key,execution_id),
      INDEX idx_locks_execution(execution_id), FOREIGN KEY(execution_id) REFERENCES delivery_executions(id))`,
  ];
  for (const table of tables)
    await pool.query(
      'CREATE TABLE IF NOT EXISTS ' + table + ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin',
    );
}

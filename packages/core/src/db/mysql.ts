import mysql, { type Pool, type RowDataPacket } from 'mysql2/promise';
import type { AppConfig } from '../config.js';

export function createMySqlPool(config: AppConfig) {
  return mysql.createPool({
    host: config.mysqlHost,
    port: config.mysqlPort,
    user: config.mysqlUser,
    password: config.mysqlPassword,
    database: config.mysqlDatabase,
    connectionLimit: config.mysqlConnectionLimit,
    charset: 'utf8mb4',
  });
}

const timestamps = `created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)`;
const sessionFK = 'session_id CHAR(36) NOT NULL, FOREIGN KEY (session_id) REFERENCES issue_sessions(id)';
const controlColumns = [
  "session_kind VARCHAR(16) NOT NULL DEFAULT 'issue'",
  'auto_fix_attempts INT NOT NULL DEFAULT 0',
  'last_failed_pipeline_id BIGINT NULL',
  'recovery_attempts INT NOT NULL DEFAULT 0',
];
const sessionKey = 'UNIQUE KEY session_resource(session_kind, hub_project_id, hub_issue_iid)';

export async function initMySqlSchema(pool: Pool) {
  const tables = [
    `issue_sessions (id CHAR(36) PRIMARY KEY, hub_project_id BIGINT NOT NULL, hub_issue_iid BIGINT NOT NULL,
      issue_title VARCHAR(512) NOT NULL, source_key VARCHAR(255), INDEX(source_key), reset_at DATETIME(3), agent_session_id VARCHAR(128), last_message_seq INT NOT NULL DEFAULT 0,
      status VARCHAR(32) NOT NULL DEFAULT 'CODING',
      permission_mode VARCHAR(32) NOT NULL DEFAULT 'default', approval_mode VARCHAR(16) NOT NULL DEFAULT 'auto', active_note_id BIGINT,
      stop_requested BOOLEAN NOT NULL DEFAULT FALSE, locked_by_pod VARCHAR(192), lock_expires_at DATETIME(3), ${timestamps}, ${controlColumns.join(', ')}, ${sessionKey})`,
    `session_inbox (id BIGINT AUTO_INCREMENT PRIMARY KEY, session_id CHAR(36), FOREIGN KEY (session_id) REFERENCES issue_sessions(id),
      event_id VARCHAR(64) NOT NULL, source_kind VARCHAR(32) NOT NULL,
      sender_username VARCHAR(128), sender_id BIGINT, discussion_id VARCHAR(128), content MEDIUMTEXT NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'PENDING', created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
      consumed_at DATETIME(3), UNIQUE(session_id, event_id), INDEX(session_id, status, id))`,
    `session_messages (id BIGINT AUTO_INCREMENT PRIMARY KEY, ${sessionFK}, seq INT NOT NULL,
      message_uuid VARCHAR(64), message_type VARCHAR(64) NOT NULL, raw_json_line MEDIUMTEXT NOT NULL,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), UNIQUE(session_id, seq))`,
    `session_worktrees (id CHAR(36) PRIMARY KEY, ${sessionFK}, target_project_id BIGINT NOT NULL,
      target_project_path VARCHAR(255) NOT NULL, repo_http_url VARCHAR(1024) NOT NULL,
      directory_name VARCHAR(255) NOT NULL, branch_name VARCHAR(255) NOT NULL, base_branch VARCHAR(255) NOT NULL,
      last_commit_sha VARCHAR(64), uncommitted_diff MEDIUMTEXT, status VARCHAR(32) NOT NULL, ${timestamps},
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
      status VARCHAR(32) NOT NULL DEFAULT 'PENDING', decided_by VARCHAR(128), decision_comment TEXT,
      created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), decided_at DATETIME(3),
      INDEX(session_id, status, created_at), INDEX(gitlab_note_id))`,
  ];
  for (const table of tables)
    await pool.query(
      'CREATE TABLE IF NOT EXISTS ' + table + ' ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin',
    );
  const [legacyWatches] = await pool.query<RowDataPacket[]>(`SELECT 1 FROM INFORMATION_SCHEMA.TABLES
    WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='session_pipeline_watches'`);
  if (legacyWatches.length) await pool.query(`INSERT IGNORE INTO session_watches
    (id,session_id,watch_kind,target_project_id,resource_iid,ref_name,target_states,reason,created_at,next_check_at,expires_at)
    SELECT id,session_id,'pipeline',target_project_id,pipeline_id,ref_name,'["success","failed","canceled","skipped"]',
      'Migrated pipeline watch',created_at,NOW(3),DATE_ADD(NOW(3), INTERVAL 7 DAY) FROM session_pipeline_watches WHERE status='PENDING'`);
  // In the legacy schema the runtime ID is the VARCHAR(128) immediately before its message cursor.
  const [columns] = await pool.query<RowDataPacket[]>('SHOW COLUMNS FROM issue_sessions');
  const legacyId = columns[columns.findIndex(column => column.Field === 'last_message_seq') - 1];
  if (legacyId?.Type === 'varchar(128)' && legacyId.Field.endsWith('_session_id') &&
      !columns.some(column => column.Field === 'agent_session_id')) {
    try {
      await pool.query('ALTER TABLE issue_sessions RENAME COLUMN ?? TO agent_session_id', [legacyId.Field]);
    } catch (error) {
      const [current] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM issue_sessions WHERE Field='agent_session_id'");
      if (!current.length) throw error;
    }
  }
  for (const [table, column, type] of [
    ['issue_sessions', 'approval_mode', "VARCHAR(16) NOT NULL DEFAULT 'auto'"],
    ['session_merge_requests', 'promotion', 'JSON'],
    ['issue_sessions', 'promotion_batch', 'JSON'],
    ['issue_sessions', 'promotion_due_at', 'DATETIME(3), ADD INDEX(promotion_due_at)'],
    ['issue_sessions', 'reset_at', 'DATETIME(3)'],
    ['issue_sessions', 'source_key', 'VARCHAR(255), ADD INDEX(source_key)'],
    ['approval_requests', 'is_prod', 'BOOLEAN NOT NULL DEFAULT FALSE'],
    ['approval_requests', 'remote_tool_name', 'TEXT'],
    ['session_inbox', 'sender_id', 'BIGINT'],
    ['session_inbox', 'push_key', 'VARCHAR(64), ADD UNIQUE INDEX(push_key)'],
    ['session_inbox', 'route_due_at', 'DATETIME(3), ADD INDEX(route_due_at)'],
    ['session_inbox', 'push_source_key', 'VARCHAR(255), ADD INDEX(push_source_key,route_due_at)'],
  ]) {
    const [existing] = await pool.query<RowDataPacket[]>('SHOW COLUMNS FROM ?? WHERE Field=?', [table, column]);
    if (existing.length) continue;
    try {
      await pool.query('ALTER TABLE ?? ADD COLUMN ?? ' + type, [table, column]);
    } catch (error) {
      // Concurrent startup may have added this column after the check.
      if ((error as { code?: string }).code !== 'ER_DUP_FIELDNAME') throw error;
    }
  }
  const [inboxSession] = await pool.query<RowDataPacket[]>("SHOW COLUMNS FROM session_inbox WHERE Field='session_id'");
  if (inboxSession[0]?.Null === 'NO') await pool.query('ALTER TABLE session_inbox MODIFY session_id CHAR(36) NULL');
  // The legacy unnamed unique key takes its first column's name in MySQL.
  const [legacy] = await pool.query<RowDataPacket[]>("SHOW INDEX FROM issue_sessions WHERE Key_name='hub_project_id'");
  if (legacy.length) {
    try {
      await pool.query('ALTER TABLE issue_sessions DROP INDEX hub_project_id, ' +
        [...controlColumns, sessionKey].map(definition => 'ADD ' + definition).join(', '));
    } catch (error) {
      // Another pod can finish this atomic ALTER after the read above.
      const [current] = await pool.query<RowDataPacket[]>("SHOW INDEX FROM issue_sessions WHERE Key_name='session_resource'");
      if (!current.length) throw error;
    }
  }
}

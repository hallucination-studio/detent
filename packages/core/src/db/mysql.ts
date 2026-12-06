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
    try { await migrate(cx); }
    finally { await cx.query("SELECT RELEASE_LOCK(SHA2(CONCAT(DATABASE(),'/detent-schema'),256))"); }
  } finally { cx.release(); }
}

async function migrate(pool: PoolConnection) {
  const tables = [
    `webhook_events (event_id CHAR(64) PRIMARY KEY, queue_key VARCHAR(255) NOT NULL,
      payload JSON NOT NULL, status VARCHAR(16) NOT NULL DEFAULT 'PENDING', attempts INT NOT NULL DEFAULT 0,
      next_attempt_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3), lease_until DATETIME(3), lease_owner CHAR(36),
      ${timestamps}, INDEX(lease_owner), INDEX(status,next_attempt_at), INDEX(status,lease_until), INDEX(queue_key,status,created_at))`,
    `issue_sessions (id CHAR(36) PRIMARY KEY, hub_project_id BIGINT NOT NULL, hub_issue_iid BIGINT,
      issue_title VARCHAR(512) NOT NULL, source_key VARCHAR(255), INDEX(source_key), reset_at DATETIME(3), continuation_speaker_ids JSON, agent_session_id VARCHAR(128), last_message_seq INT NOT NULL DEFAULT 0,
      status VARCHAR(32) NOT NULL DEFAULT 'CODING',
      permission_mode VARCHAR(32) NOT NULL DEFAULT 'default', approval_mode VARCHAR(16) NOT NULL DEFAULT 'auto', active_note_id BIGINT,
      stop_requested BOOLEAN NOT NULL DEFAULT FALSE, locked_by_pod VARCHAR(192), lock_expires_at DATETIME(3), ${timestamps}, recovery_attempts INT NOT NULL DEFAULT 0, ${sessionKey})`,
    `session_inbox (id BIGINT AUTO_INCREMENT PRIMARY KEY, session_id CHAR(36), FOREIGN KEY (session_id) REFERENCES issue_sessions(id),
      event_id VARCHAR(64) NOT NULL, source_kind VARCHAR(32) NOT NULL, continues_turn BOOLEAN NOT NULL DEFAULT FALSE,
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
    `session_worktree_chunks (worktree_id CHAR(36) NOT NULL, part VARCHAR(8) NOT NULL, seq INT UNSIGNED NOT NULL,
      content MEDIUMBLOB NOT NULL, PRIMARY KEY(worktree_id,part,seq),
      FOREIGN KEY(worktree_id) REFERENCES session_worktrees(id) ON DELETE CASCADE)`,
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
    ['issue_sessions', 'recovery_attempts', 'INT NOT NULL DEFAULT 0'],
    ['issue_sessions', 'continuation_speaker_ids', 'JSON'],
    ['issue_sessions', 'plan_stop_owner', 'VARCHAR(192)'],
    ['issue_sessions', 'handed_back', 'BOOLEAN NOT NULL DEFAULT FALSE'],
    ['issue_sessions', 'reset_at', 'DATETIME(3)'],
    ['issue_sessions', 'source_key', 'VARCHAR(255), ADD INDEX(source_key)'],
    ['webhook_events', 'arrival', 'BIGINT UNSIGNED NOT NULL AUTO_INCREMENT UNIQUE'],
    ['approval_requests', 'is_prod', 'BOOLEAN NOT NULL DEFAULT FALSE'],
    ['approval_requests', 'remote_tool_name', 'TEXT'],
    ['approval_requests', 'dispatch_state', 'VARCHAR(16), ADD INDEX(dispatch_state, session_id)'],
    ['approval_requests', 'decided_by_id', 'BIGINT'],
    ['approval_requests', 'remote_server_url', 'TEXT'],
    ['session_worktrees', 'archive_after_lease', 'BOOLEAN NOT NULL DEFAULT FALSE'],
    ['session_inbox', 'claimed_by', 'VARCHAR(192)'],
    ['session_inbox', 'continues_turn', 'BOOLEAN NOT NULL DEFAULT FALSE'],
    ['session_inbox', 'sender_id', 'BIGINT'],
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
  if (columns.some(column => column.Field === 'session_kind')) {
    // Preserve historical IDs for audit foreign keys. Only live Hub Issues have an Issue IID.
    await pool.query(`CREATE TABLE IF NOT EXISTS archived_mr_sessions (session_id CHAR(36) PRIMARY KEY,
      project_id BIGINT NOT NULL, mr_iid BIGINT NOT NULL, archived_at DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3)) ENGINE=InnoDB`);
    await pool.query("INSERT IGNORE INTO archived_mr_sessions(session_id,project_id,mr_iid) SELECT id,hub_project_id,hub_issue_iid FROM issue_sessions WHERE session_kind='mr' AND hub_issue_iid IS NOT NULL");
    await pool.query('ALTER TABLE issue_sessions MODIFY hub_issue_iid BIGINT NULL');
    await pool.query("UPDATE issue_sessions SET hub_issue_iid=NULL,status='DONE',source_key=NULL,locked_by_pod=NULL,lock_expires_at=NULL WHERE session_kind='mr'");
    for (const table of ['session_watches','approval_requests','session_inbox']) {
      await pool.query(`UPDATE ?? t JOIN archived_mr_sessions a ON a.session_id=t.session_id SET t.status='EXPIRED' WHERE t.status IN ('PENDING','CLAIMED')`, [table]);
    }
    await pool.query('ALTER TABLE issue_sessions DROP INDEX session_resource, DROP COLUMN session_kind, ADD ' + sessionKey);
  }
  const obsolete = {
    issue_sessions: ['promotion_batch', 'promotion_due_at', 'auto_fix_attempts', 'last_failed_pipeline_id'],
    session_merge_requests: ['promotion'], session_inbox: ['push_key', 'route_due_at', 'push_source_key'],
  };
  for (const [table, fields] of Object.entries(obsolete)) {
    const [present] = await pool.query<RowDataPacket[]>('SHOW COLUMNS FROM ??', [table]);
    const drop = fields.filter(field => present.some(column => column.Field === field));
    if (drop.length) {
      if (table === 'session_inbox' && drop.includes('route_due_at')) {
        await pool.query('LOCK TABLES session_inbox WRITE, webhook_events WRITE');
        try {
          // Retain the received push data through the cutover, including work queued by the last old pod.
          await pool.query(`INSERT IGNORE INTO webhook_events(event_id,queue_key,payload)
            SELECT event_id,SHA2(CONCAT_WS('/',JSON_UNQUOTE(JSON_EXTRACT(content,'$.project.id')),
              JSON_UNQUOTE(JSON_EXTRACT(content,'$.kind')),COALESCE(JSON_UNQUOTE(JSON_EXTRACT(content,'$.ref')),event_id)),256),content
            FROM session_inbox WHERE session_id IS NULL AND status='PENDING' AND route_due_at IS NOT NULL AND JSON_VALID(content) ORDER BY id`);
          await pool.query("UPDATE session_inbox SET status='EXPIRED' WHERE session_id IS NULL AND status='PENDING'");
          await pool.query('ALTER TABLE ?? ' + drop.map(() => 'DROP COLUMN ??').join(', '), [table, ...drop]);
        } finally { await pool.query('UNLOCK TABLES'); }
        continue;
      }
      await pool.query('ALTER TABLE ?? ' + drop.map(() => 'DROP COLUMN ??').join(', '), [table, ...drop]);
    }
  }
}

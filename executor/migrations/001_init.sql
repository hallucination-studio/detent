CREATE TABLE cases (
  case_id VARBINARY(128) PRIMARY KEY,
  permission_domain VARBINARY(1024) NOT NULL,
  origin_channel VARCHAR(32) NOT NULL,
  origin_project_id VARBINARY(1024) NOT NULL,
  origin_topic VARBINARY(2048) NOT NULL,
  thread_scope VARBINARY(2048) NOT NULL,
  speaker_id VARBINARY(1024) NOT NULL,
  audience VARCHAR(16) NOT NULL CHECK (audience IN ('public','internal','confidential','restricted')),
  internal_flag TINYINT UNSIGNED NOT NULL CHECK (internal_flag IN (0,1)),
  session_id VARBINARY(128) NOT NULL,
  session_writer_epoch BIGINT UNSIGNED NOT NULL DEFAULT 0,
  status VARCHAR(24) NOT NULL CHECK (status IN ('ACTIVE','WATCHING','WAITING_APPROVAL','BLOCKED','DONE')),
  watches_json MEDIUMBLOB NOT NULL,
  budget_json BLOB NOT NULL,
  due_at DATETIME(3),
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY case_session (session_id),
  KEY case_due (permission_domain,origin_channel,status,due_at),
  KEY case_project (permission_domain,origin_channel,origin_project_id,updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE inbox_wakeups (
  wakeup_id VARBINARY(128) PRIMARY KEY,
  case_id VARBINARY(128) NOT NULL,
  permission_domain VARBINARY(1024) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  dedup_key VARBINARY(256) NOT NULL,
  kind VARCHAR(24) NOT NULL CHECK (kind IN ('WEBHOOK','WATCH_MATCH','OVERDUE_POLL','APPROVAL_SETTLED','PIPELINE_FAILED')),
  state VARCHAR(16) NOT NULL DEFAULT 'READY' CHECK (state IN ('READY','ADMITTED','SETTLED')),
  lease_owner VARBINARY(128),
  lease_until DATETIME(3),
  generation BIGINT UNSIGNED NOT NULL DEFAULT 0,
  dsh_message_id VARBINARY(64) NOT NULL,
  payload_json MEDIUMBLOB NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY wake_once (case_id,dedup_key),
  KEY wake_queue (permission_domain,channel,state,lease_until,created_at),
  FOREIGN KEY (case_id) REFERENCES cases(case_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE watches (
  watch_id VARBINARY(128) PRIMARY KEY,
  case_id VARBINARY(128) NOT NULL,
  kind VARCHAR(24) NOT NULL CHECK (kind IN ('gitlab_pipeline','gitlab_mr','http_poll','timer')),
  service_id VARBINARY(128),
  project_id VARBINARY(1024),
  repo VARBINARY(1024),
  target_id VARBINARY(1024) NOT NULL,
  target_sha VARBINARY(64),
  status VARCHAR(16) NOT NULL CHECK (status IN ('OPEN','MATCHED','CANCELED','EXPIRED')),
  next_poll_at DATETIME(3) NOT NULL,
  timeout_at DATETIME(3) NOT NULL,
  watch_json MEDIUMBLOB NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY watch_case (case_id,status),
  KEY watch_target (kind,project_id,target_id,status),
  KEY watch_repo (kind,repo,target_sha,status),
  KEY watch_due (status,next_poll_at),
  KEY watch_timeout (status,timeout_at),
  FOREIGN KEY (case_id) REFERENCES cases(case_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE webhook_inbox (
  event_key VARBINARY(64) NOT NULL,
  permission_domain VARBINARY(1024) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  source VARCHAR(64) NOT NULL,
  payload_hash VARBINARY(64) NOT NULL,
  payload_json MEDIUMBLOB NOT NULL,
  state VARCHAR(16) NOT NULL CHECK (state IN ('PENDING','DELIVERED','CONFLICT','FAILED')),
  attempts INT UNSIGNED NOT NULL,
  next_attempt_at DATETIME(3) NOT NULL,
  lease_owner VARBINARY(128),
  lease_until DATETIME(3),
  last_error VARCHAR(128),
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (permission_domain,channel,event_key),
  KEY inbox_queue (permission_domain,channel,source,state,next_attempt_at,lease_until)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE delivery_outbox (
  outbox_id VARBINARY(128) PRIMARY KEY,
  dedup_key VARBINARY(256) NOT NULL,
  case_id VARBINARY(128),
  permission_domain VARBINARY(1024) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  destination VARBINARY(2048) NOT NULL,
  kind VARCHAR(24) NOT NULL,
  payload_json MEDIUMBLOB NOT NULL,
  state VARCHAR(16) NOT NULL CHECK (state IN ('PENDING','SENT','FAILED')),
  attempts INT UNSIGNED NOT NULL,
  next_attempt_at DATETIME(3) NOT NULL,
  lease_owner VARBINARY(128),
  lease_until DATETIME(3),
  external_ref VARBINARY(256),
  last_error VARCHAR(128),
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY outbox_once (permission_domain,channel,dedup_key),
  KEY outbox_queue (permission_domain,channel,state,next_attempt_at,lease_until),
  FOREIGN KEY (case_id) REFERENCES cases(case_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE reconcile_jobs (
  job_id VARBINARY(128) PRIMARY KEY,
  effect_id VARBINARY(128) NOT NULL UNIQUE,
  proposal_id VARBINARY(32) NOT NULL,
  permission_domain VARBINARY(1024) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  mode VARCHAR(16) NOT NULL CHECK (mode IN ('lookup','auto','manual')),
  state VARCHAR(16) NOT NULL CHECK (state IN ('PENDING','SETTLED','EXPIRED')),
  attempts INT UNSIGNED NOT NULL,
  next_attempt_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  lease_owner VARBINARY(128),
  lease_until DATETIME(3),
  last_outcome VARCHAR(32),
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY reconcile_queue (permission_domain,channel,state,next_attempt_at,lease_until),
  KEY reconcile_expiry (state,expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE control_seals (
  seal_id VARBINARY(128) PRIMARY KEY,
  mac VARBINARY(64) NOT NULL,
  body_blob LONGBLOB NOT NULL,
  version BIGINT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE session_writer_leases (
  session_key VARBINARY(64) PRIMARY KEY,
  writer_owner VARBINARY(128) NOT NULL,
  session_writer_epoch BIGINT UNSIGNED NOT NULL,
  lease_until DATETIME(3),
  updated_at DATETIME(3) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE schedule_fires (
  fire_key VARBINARY(64) PRIMARY KEY,
  permission_domain VARBINARY(1024) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  project_id VARBINARY(128) NOT NULL,
  schedule_id VARBINARY(128) NOT NULL,
  scheduled_for DATETIME(3) NOT NULL,
  case_id VARBINARY(128),
  status VARCHAR(16) NOT NULL CHECK (status IN ('CLAIMED','DISPATCHED','FAILED')),
  owner VARBINARY(128) NOT NULL,
  last_error VARCHAR(128),
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY fire_slot (permission_domain,channel,scheduled_for)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE control_cursors (
  cursor_key VARBINARY(256) PRIMARY KEY,
  permission_domain VARBINARY(1024) NOT NULL,
  channel VARCHAR(32) NOT NULL,
  cursor_value VARBINARY(1024) NOT NULL,
  updated_at DATETIME(3) NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

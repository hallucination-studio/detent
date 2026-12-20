ALTER TABLE cases
  ADD COLUMN session_writer_epoch BIGINT UNSIGNED NOT NULL DEFAULT 0 AFTER session_id;

CREATE TABLE watches (
  watch_id VARBINARY(128) NOT NULL PRIMARY KEY,
  case_id VARBINARY(128) NOT NULL,
  kind VARCHAR(16) NOT NULL,
  adapter_id VARBINARY(128) NULL,
  binding VARBINARY(128) NULL,
  resource_key VARBINARY(256) NULL,
  project_id VARBINARY(128) NULL,
  target_id VARBINARY(256) NOT NULL,
  target_sha VARBINARY(64) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'OPEN',
  next_poll_at DATETIME(3) NOT NULL,
  timeout_at DATETIME(3) NOT NULL,
  watch_json VARBINARY(16384) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY idx_watches_poll (status, next_poll_at),
  KEY idx_watches_lookup (status, kind, adapter_id, project_id, target_id),
  KEY idx_watches_case (case_id, status),
  FOREIGN KEY (case_id) REFERENCES cases(case_id),
  CHECK (kind IN ('adapter','timer')),
  CHECK (status IN ('OPEN','MATCHED','EXPIRED','CANCELED'))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE webhook_inbox (
  event_key VARBINARY(64) NOT NULL PRIMARY KEY,
  source VARCHAR(64) NOT NULL DEFAULT 'webhook',
  payload_hash VARBINARY(64) NOT NULL,
  payload_json MEDIUMBLOB NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at DATETIME(3) NOT NULL,
  lease_owner VARBINARY(128) NULL,
  lease_until DATETIME(3) NULL,
  last_error VARCHAR(128) NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY idx_webhook_claim (state, next_attempt_at, lease_until),
  KEY idx_webhook_source_claim (source, state, next_attempt_at, lease_until),
  CHECK (state IN ('PENDING','DELIVERED','CONFLICT','FAILED'))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE delivery_outbox (
  outbox_id VARBINARY(128) NOT NULL PRIMARY KEY,
  dedup_key VARBINARY(256) NOT NULL,
  case_id VARBINARY(128) NULL,
  channel VARCHAR(32) NOT NULL,
  destination VARBINARY(512) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  payload_json MEDIUMBLOB NOT NULL,
  state VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at DATETIME(3) NOT NULL,
  lease_owner VARBINARY(128) NULL,
  lease_until DATETIME(3) NULL,
  external_ref VARBINARY(256) NULL,
  last_error VARCHAR(128) NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY unique_outbox_dedup (dedup_key),
  KEY idx_outbox_claim (state, next_attempt_at, lease_until),
  KEY idx_outbox_case (case_id),
  CHECK (kind IN ('reply','running_note','approval_card','notice','continuation','route')),
  CHECK (state IN ('PENDING','SENT','FAILED'))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE reconcile_jobs (
  job_id VARBINARY(128) NOT NULL PRIMARY KEY,
  effect_id VARBINARY(64) NOT NULL,
  change_id VARBINARY(32) NOT NULL,
  mode VARCHAR(16) NOT NULL DEFAULT 'lookup',
  state VARCHAR(16) NOT NULL DEFAULT 'PENDING',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  next_attempt_at DATETIME(3) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  lease_owner VARBINARY(128) NULL,
  lease_until DATETIME(3) NULL,
  last_outcome VARCHAR(32) NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  UNIQUE KEY unique_reconcile_effect (effect_id),
  KEY idx_reconcile_claim (state, next_attempt_at, lease_until),
  CHECK (mode IN ('lookup','auto','manual')),
  CHECK (state IN ('PENDING','SETTLED','EXPIRED'))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE control_seals (
  seal_id VARBINARY(128) NOT NULL PRIMARY KEY,
  mac VARBINARY(64) NOT NULL,
  body_blob LONGBLOB NOT NULL,
  version BIGINT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE session_writer_leases (
  session_key VARBINARY(64) NOT NULL PRIMARY KEY,
  writer_owner VARBINARY(128) NULL,
  session_writer_epoch BIGINT UNSIGNED NOT NULL DEFAULT 0,
  lease_until DATETIME(3) NULL,
  updated_at DATETIME(3) NOT NULL
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

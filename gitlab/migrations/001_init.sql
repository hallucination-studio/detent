CREATE TABLE inbox (
  seq BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
  row_kind TINYINT UNSIGNED NOT NULL,
  record_key VARBINARY(1664) NOT NULL,
  queue_key VARBINARY(1664) NOT NULL,
  payload MEDIUMBLOB NULL,
  payload_digest BINARY(32) NULL,
  failure VARCHAR(64) NULL,
  lease_owner BINARY(16) NULL,
  lease_epoch BIGINT UNSIGNED NOT NULL DEFAULT 0,
  lease_until DATETIME(3) NULL,
  claimed_through BIGINT UNSIGNED NULL,
  pending TINYINT UNSIGNED GENERATED ALWAYS AS
    (CASE WHEN row_kind = 1 AND payload IS NOT NULL AND failure IS NULL THEN 1 ELSE 0 END) STORED,
  UNIQUE KEY record_identity (row_kind, record_key),
  KEY inbox_pending (queue_key, pending, seq),
  KEY pending_scan (pending, seq),
  KEY lease_scan (row_kind, lease_until, seq),
  CHECK (row_kind IN (0, 1)),
  CHECK ((lease_owner IS NULL AND lease_until IS NULL) OR (lease_owner IS NOT NULL AND lease_until IS NOT NULL)),
  CHECK ((row_kind = 0 AND record_key = queue_key AND payload IS NULL AND payload_digest IS NULL AND failure IS NULL)
    OR (row_kind = 1 AND lease_owner IS NULL AND lease_until IS NULL AND claimed_through IS NULL))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE approval_proposals (
  code VARBINARY(10) NOT NULL PRIMARY KEY,
  project_id BIGINT UNSIGNED NOT NULL,
  issue_iid BIGINT UNSIGNED NOT NULL,
  unit_id VARBINARY(1024) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  resource_scope VARBINARY(1024) NULL,
  baseline BINARY(32) NOT NULL,
  proposal VARBINARY(16384) NOT NULL,
  status VARCHAR(16) NOT NULL,
  revision BIGINT UNSIGNED NOT NULL DEFAULT 1,
  active_marker TINYINT UNSIGNED GENERATED ALWAYS AS (CASE WHEN status = 'active' THEN 1 ELSE NULL END) STORED,
  UNIQUE KEY one_active (project_id, issue_iid, unit_id, kind, active_marker),
  KEY drift_by_scope (resource_scope, status),
  KEY drift_by_unit (project_id, issue_iid, unit_id, status),
  CHECK (OCTET_LENGTH(code) = 10),
  CHECK (project_id BETWEEN 1 AND 9007199254740991),
  CHECK (issue_iid BETWEEN 1 AND 9007199254740991),
  CHECK (kind IN ('code_mr_merge', 'job_trigger', 'side_effect_grant')),
  CHECK (status IN ('active', 'drifted', 'superseded')),
  CHECK (revision BETWEEN 1 AND 9007199254740991)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE approval_votes (
  code VARBINARY(10) NOT NULL,
  actor_id BIGINT UNSIGNED NOT NULL,
  username VARBINARY(1024) NOT NULL,
  actor_roles VARBINARY(4096) NOT NULL,
  voted_at DATETIME(3) NOT NULL,
  PRIMARY KEY (code, actor_id),
  CHECK (actor_id BETWEEN 1 AND 9007199254740991),
  FOREIGN KEY (code) REFERENCES approval_proposals(code)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

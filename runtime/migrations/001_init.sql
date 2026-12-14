CREATE TABLE IF NOT EXISTS runtime_units (
  unit_hash BINARY(32) NOT NULL PRIMARY KEY,
  project_id BIGINT UNSIGNED NOT NULL,
  issue_iid BIGINT UNSIGNED NOT NULL,
  unit_id VARBINARY(1024) NOT NULL,
  trust_domain VARBINARY(1024) NOT NULL,
  classification TINYINT UNSIGNED NOT NULL,
  CHECK (project_id BETWEEN 1 AND 9007199254740991),
  CHECK (issue_iid BETWEEN 1 AND 9007199254740991),
  CHECK (OCTET_LENGTH(unit_id) > 0),
  CHECK (OCTET_LENGTH(trust_domain) > 0),
  CHECK (classification BETWEEN 0 AND 3)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS runtime_domains (
  project_id BIGINT UNSIGNED NOT NULL,
  issue_iid BIGINT UNSIGNED NOT NULL,
  trust_domain VARBINARY(1024) NOT NULL,
  classification TINYINT UNSIGNED NOT NULL,
  lease_owner BINARY(16) NULL,
  lease_epoch BIGINT UNSIGNED NOT NULL DEFAULT 0,
  lease_until DATETIME(3) NULL,
  PRIMARY KEY (project_id, issue_iid, trust_domain),
  CHECK (project_id BETWEEN 1 AND 9007199254740991),
  CHECK (issue_iid BETWEEN 1 AND 9007199254740991),
  CHECK (OCTET_LENGTH(trust_domain) > 0),
  CHECK (classification BETWEEN 0 AND 3),
  CHECK ((lease_owner IS NULL AND lease_until IS NULL) OR (lease_owner IS NOT NULL AND lease_until IS NOT NULL))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS runtime_sessions (
  project_id BIGINT UNSIGNED NOT NULL,
  issue_iid BIGINT UNSIGNED NOT NULL,
  trust_domain VARBINARY(1024) NOT NULL,
  runtime_mode VARCHAR(16) NOT NULL,
  session_id VARBINARY(256) NOT NULL,
  snapshot_version BIGINT UNSIGNED NOT NULL DEFAULT 0,
  snapshot_format SMALLINT UNSIGNED NOT NULL DEFAULT 4,
  project_segment VARBINARY(255) NULL,
  session_log LONGBLOB NULL,
  child_logs LONGBLOB NULL,
  manifest MEDIUMBLOB NULL,
  snapshot_digest BINARY(32) NULL,
  encryption_key_id VARBINARY(128) NULL,
  last_event_id VARBINARY(1024) NULL,
  updated_at DATETIME(3) NOT NULL,
  PRIMARY KEY (project_id, issue_iid, trust_domain, runtime_mode),
  CHECK (runtime_mode IN ('hot-chat', 'lab')),
  CHECK ((snapshot_version = 0 AND project_segment IS NULL AND session_log IS NULL AND child_logs IS NULL
          AND manifest IS NULL AND snapshot_digest IS NULL)
      OR (snapshot_version > 0 AND project_segment IS NOT NULL AND session_log IS NOT NULL
          AND manifest IS NOT NULL AND snapshot_digest IS NOT NULL)),
  FOREIGN KEY (project_id, issue_iid, trust_domain) REFERENCES runtime_domains (project_id, issue_iid, trust_domain)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS liquid_artifacts (
  artifact_id BINARY(16) NOT NULL PRIMARY KEY,
  issue_ref VARBINARY(256) NOT NULL,
  resource_scope VARBINARY(1024) NOT NULL,
  effect_family VARCHAR(32) NOT NULL,
  classification TINYINT UNSIGNED NOT NULL,
  archived_at DATETIME(3) NOT NULL,
  script_name VARBINARY(256) NOT NULL,
  script_sha256 BINARY(32) NOT NULL,
  receipt_digest BINARY(32) NOT NULL,
  index_bytes VARBINARY(2048) NOT NULL,
  script MEDIUMBLOB NOT NULL,
  evidence MEDIUMBLOB NOT NULL,
  KEY by_family_class_time (effect_family, classification, archived_at),
  KEY by_class_time (classification, archived_at),
  CHECK (OCTET_LENGTH(issue_ref) > 0),
  CHECK (OCTET_LENGTH(resource_scope) > 0),
  CHECK (classification BETWEEN 0 AND 3),
  CHECK (OCTET_LENGTH(script_name) > 0),
  CHECK (OCTET_LENGTH(index_bytes) BETWEEN 1 AND 2048),
  CHECK (OCTET_LENGTH(script) BETWEEN 1 AND 524288),
  CHECK (OCTET_LENGTH(evidence) BETWEEN 1 AND 524288)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

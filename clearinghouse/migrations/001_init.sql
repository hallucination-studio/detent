CREATE TABLE ledger_heads (
  resource_scope VARBINARY(1024) NOT NULL PRIMARY KEY,
  fencing_epoch BIGINT UNSIGNED NOT NULL DEFAULT 0,
  receipt_seq BIGINT UNSIGNED NOT NULL DEFAULT 0,
  exception_seq BIGINT UNSIGNED NOT NULL DEFAULT 0,
  checkpoint_seq BIGINT UNSIGNED NOT NULL DEFAULT 0,
  receipt_chain_digest BINARY(32) NULL,
  exception_chain_digest BINARY(32) NULL,
  checkpoint_digest BINARY(32) NULL,
  checkpoint_receipt_seq BIGINT UNSIGNED NOT NULL DEFAULT 0,
  checkpoint_exception_seq BIGINT UNSIGNED NOT NULL DEFAULT 0,
  CHECK (
    (resource_scope = X'' AND fencing_epoch = 0) OR
    (resource_scope <> X'' AND receipt_seq = 0 AND exception_seq = 0 AND checkpoint_seq = 0
      AND receipt_chain_digest IS NULL AND exception_chain_digest IS NULL AND checkpoint_digest IS NULL
      AND checkpoint_receipt_seq = 0 AND checkpoint_exception_seq = 0)
  )
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

INSERT INTO ledger_heads (resource_scope) VALUES (X'');

CREATE TABLE grants (
  grant_id VARBINARY(256) NOT NULL PRIMARY KEY,
  issue_ref VARBINARY(1024) NOT NULL,
  resource_scope VARBINARY(1024) NOT NULL,
  change_digest VARBINARY(64) NOT NULL,
  authorized_targets_digest VARBINARY(64) NOT NULL,
  granted_budget BIGINT UNSIGNED NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  approver_id VARBINARY(8192) NOT NULL,
  authorization VARCHAR(32) NOT NULL DEFAULT '',
  approval_note_ref VARBINARY(256) NULL,
  UNIQUE KEY approval_once (approval_note_ref),
  single_use TINYINT UNSIGNED NOT NULL DEFAULT 0,
  revoked TINYINT UNSIGNED NOT NULL DEFAULT 0,
  UNIQUE KEY grant_binding (grant_id, resource_scope),
  KEY budget_lookup (resource_scope, authorized_targets_digest, grant_id),
  CHECK (OCTET_LENGTH(resource_scope) > 0),
  CHECK (OCTET_LENGTH(change_digest) > 0),
  CHECK (OCTET_LENGTH(authorized_targets_digest) > 0),
  CHECK (granted_budget BETWEEN 1 AND 9007199254740991),
  CHECK (single_use IN (0, 1)),
  CHECK (revoked IN (0, 1)),
  FOREIGN KEY (resource_scope) REFERENCES ledger_heads(resource_scope)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE budget_reservations (
  reservation_id VARBINARY(256) NOT NULL PRIMARY KEY,
  grant_id VARBINARY(256) NOT NULL,
  resource_scope VARBINARY(1024) NOT NULL,
  fencing_epoch BIGINT UNSIGNED NOT NULL,
  requested_budget BIGINT UNSIGNED NOT NULL,
  free_units BIGINT UNSIGNED NOT NULL,
  consumed BIGINT UNSIGNED NOT NULL DEFAULT 0,
  released BIGINT UNSIGNED NOT NULL DEFAULT 0,
  state VARCHAR(16) NOT NULL DEFAULT 'RESERVED',
  UNIQUE KEY scope_epoch (resource_scope, fencing_epoch),
  UNIQUE KEY reservation_binding (reservation_id, grant_id, resource_scope, fencing_epoch),
  KEY by_grant (grant_id, resource_scope),
  CHECK (fencing_epoch BETWEEN 1 AND 9007199254740991),
  CHECK (requested_budget BETWEEN 1 AND 9007199254740991),
  CHECK (free_units <= requested_budget),
  CHECK (consumed <= requested_budget),
  CHECK (released <= requested_budget),
  CHECK (consumed + released + free_units <= requested_budget),
  CHECK (state IN ('RESERVED', 'RELEASED')),
  CHECK (state <> 'RELEASED' OR free_units = 0),
  FOREIGN KEY (grant_id, resource_scope) REFERENCES grants(grant_id, resource_scope)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE effect_attempts (
  attempt_id VARBINARY(256) NOT NULL PRIMARY KEY,
  reservation_id VARBINARY(256) NOT NULL,
  grant_id VARBINARY(256) NOT NULL,
  resource_scope VARBINARY(1024) NOT NULL,
  fencing_epoch BIGINT UNSIGNED NOT NULL,
  effect_id VARBINARY(1024) NOT NULL,
  target_digest VARBINARY(64) NOT NULL,
  state VARCHAR(24) NOT NULL,
  total_count BIGINT UNSIGNED NOT NULL,
  applied_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
  reason VARCHAR(512) NULL,
  dispatched_at DATETIME(3) NULL,
  active_effect_id VARBINARY(1024) GENERATED ALWAYS AS
    (CASE WHEN state IN ('PROVEN_NO_EFFECT', 'ABORTED') THEN NULL ELSE effect_id END) STORED,
  UNIQUE KEY active_effect (active_effect_id),
  KEY by_scope (resource_scope, state),
  KEY attempt_binding (reservation_id, grant_id, resource_scope, fencing_epoch),
  CHECK (OCTET_LENGTH(effect_id) > 0),
  CHECK (total_count BETWEEN 1 AND 9007199254740991),
  CHECK (applied_count <= total_count),
  CHECK (state IN ('PREPARED', 'MAY_HAVE_APPLIED', 'CONFIRMED', 'PROVEN_NO_EFFECT',
    'PARTIAL', 'CLOSED_WITH_REMAINDER', 'ABORTED')),
  CHECK (
    (state = 'CONFIRMED' AND applied_count = total_count) OR
    (state IN ('PARTIAL', 'CLOSED_WITH_REMAINDER') AND applied_count > 0 AND applied_count < total_count) OR
    (state NOT IN ('CONFIRMED', 'PARTIAL', 'CLOSED_WITH_REMAINDER') AND applied_count = 0)
  ),
  FOREIGN KEY (reservation_id, grant_id, resource_scope, fencing_epoch)
    REFERENCES budget_reservations(reservation_id, grant_id, resource_scope, fencing_epoch)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE receipts (
  seq BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  attempt_id VARBINARY(256) NOT NULL,
  key_id VARBINARY(128) NOT NULL,
  body VARBINARY(8192) NOT NULL,
  KEY receipt_attempt (attempt_id),
  CHECK (seq BETWEEN 1 AND 9007199254740991),
  CHECK (OCTET_LENGTH(body) > 0),
  FOREIGN KEY (attempt_id) REFERENCES effect_attempts(attempt_id)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE item_exceptions (
  seq BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  grant_id VARBINARY(256) NOT NULL,
  key_id VARBINARY(128) NOT NULL,
  body VARBINARY(8192) NOT NULL,
  KEY exception_grant (grant_id),
  CHECK (seq BETWEEN 1 AND 9007199254740991),
  CHECK (OCTET_LENGTH(body) > 0),
  FOREIGN KEY (grant_id) REFERENCES grants(grant_id)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE checkpoints (
  seq BIGINT UNSIGNED NOT NULL PRIMARY KEY,
  key_id VARBINARY(128) NOT NULL,
  body VARBINARY(1024) NOT NULL,
  CHECK (seq BETWEEN 1 AND 9007199254740991),
  CHECK (OCTET_LENGTH(body) > 0)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

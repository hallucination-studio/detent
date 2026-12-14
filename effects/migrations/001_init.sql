CREATE TABLE protections (
  resource_scope VARBINARY(1024) NOT NULL,
  protection_epoch BIGINT UNSIGNED NOT NULL,
  action VARCHAR(40) NOT NULL,
  request_id BINARY(16) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (resource_scope, protection_epoch),
  UNIQUE KEY protection_request (request_id),
  CHECK (OCTET_LENGTH(resource_scope) > 0),
  CHECK (protection_epoch BETWEEN 1 AND 9007199254740991),
  CHECK (action IN (
    'throttle_rate',
    'pause_consumer',
    'disable_non_critical_feature',
    'block_new_writes',
    'degrade_readonly'
  ))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE egress_usage (
  resource_scope VARBINARY(1024) NOT NULL,
  spent BIGINT UNSIGNED NOT NULL DEFAULT 0,
  fencing_epoch BIGINT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (resource_scope),
  CHECK (OCTET_LENGTH(resource_scope) > 0),
  CHECK (spent <= 9007199254740991),
  CHECK (fencing_epoch <= 9007199254740991)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE schedule_fires (
  fire_key VARBINARY(256) NOT NULL PRIMARY KEY,
  project_id VARBINARY(128) NOT NULL,
  schedule_id VARBINARY(128) NOT NULL,
  scheduled_for DATETIME(3) NOT NULL,
  case_id VARBINARY(128) NULL,
  status VARCHAR(16) NOT NULL DEFAULT 'CLAIMED',
  owner VARBINARY(128) NULL,
  last_error VARCHAR(128) NULL,
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY idx_schedule_fires_lookup (project_id, schedule_id, scheduled_for),
  CHECK (status IN ('CLAIMED','DISPATCHED','FAILED'))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

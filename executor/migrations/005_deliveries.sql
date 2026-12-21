CREATE TABLE case_deliveries (
  case_id VARBINARY(128) NOT NULL PRIMARY KEY,
  permission_domain VARBINARY(256) NOT NULL,
  goal_summary VARBINARY(1024) NOT NULL,
  acceptance_criteria_json VARBINARY(8192) NOT NULL,
  change_ids_json VARBINARY(4096) NOT NULL,
  stage VARCHAR(32) NOT NULL DEFAULT 'investigating',
  created_at DATETIME(3) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY idx_deliveries_domain_stage (permission_domain, stage, updated_at),
  FOREIGN KEY (case_id) REFERENCES cases(case_id),
  CHECK (stage IN ('investigating','waiting_approval','deploying','pending_acceptance','blocked','done'))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

CREATE TABLE case_delivery_events (
  event_id VARBINARY(128) NOT NULL PRIMARY KEY,
  case_id VARBINARY(128) NOT NULL,
  layer VARCHAR(24) NOT NULL,
  status VARCHAR(16) NOT NULL,
  source VARCHAR(128) NOT NULL,
  summary VARBINARY(1024) NOT NULL,
  evidence_ref VARBINARY(256) NULL,
  observed_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL,
  KEY idx_delivery_events_case (case_id, layer, observed_at),
  FOREIGN KEY (case_id) REFERENCES cases(case_id),
  CHECK (layer IN ('engineering','execution','runtime','business')),
  CHECK (status IN ('pass','fail','unknown','gap'))
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

ALTER TABLE reconcile_jobs
  ADD COLUMN permission_domain VARBINARY(256) NOT NULL DEFAULT 'hub' AFTER change_id,
  ADD COLUMN channel VARCHAR(32) NOT NULL DEFAULT '' AFTER permission_domain,
  ADD KEY idx_reconcile_domain_claim (permission_domain, channel, state, next_attempt_at, lease_until);

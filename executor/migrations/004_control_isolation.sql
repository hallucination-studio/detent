ALTER TABLE inbox_wakeups
  ADD COLUMN permission_domain VARBINARY(256) NOT NULL DEFAULT 'hub' AFTER case_id,
  ADD COLUMN channel VARCHAR(32) NOT NULL DEFAULT '' AFTER permission_domain,
  ADD KEY idx_wakeup_domain_claim (permission_domain, channel, state, lease_until, created_at);

UPDATE inbox_wakeups w
  JOIN cases c ON c.case_id = w.case_id
  SET w.permission_domain = c.permission_domain, w.channel = c.origin_channel;

ALTER TABLE delivery_outbox
  ADD COLUMN permission_domain VARBINARY(256) NOT NULL DEFAULT 'hub' AFTER case_id,
  ADD KEY idx_outbox_domain_claim (permission_domain, channel, state, next_attempt_at, lease_until);

UPDATE delivery_outbox o
  JOIN cases c ON c.case_id = o.case_id
  SET o.permission_domain = c.permission_domain;

ALTER TABLE schedule_fires
  ADD COLUMN permission_domain VARBINARY(256) NOT NULL DEFAULT 'hub' AFTER fire_key,
  ADD COLUMN channel VARCHAR(32) NOT NULL DEFAULT '' AFTER permission_domain,
  ADD KEY idx_schedule_fires_domain_lookup (permission_domain, channel, project_id, schedule_id, scheduled_for);

CREATE TABLE control_cursors (
  cursor_key VARBINARY(256) NOT NULL PRIMARY KEY,
  permission_domain VARBINARY(256) NOT NULL DEFAULT 'hub',
  channel VARCHAR(32) NOT NULL DEFAULT '',
  cursor_value VARBINARY(1024) NOT NULL,
  updated_at DATETIME(3) NOT NULL,
  KEY idx_control_cursors_domain (permission_domain, channel)
) ENGINE=InnoDB ROW_FORMAT=DYNAMIC DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin;

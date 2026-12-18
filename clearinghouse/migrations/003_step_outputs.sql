ALTER TABLE effect_attempts
  ADD COLUMN dispatched_at DATETIME(3) NULL,
  ADD COLUMN output_json VARBINARY(16384) NULL,
  ADD COLUMN output_digest VARBINARY(64) NULL;

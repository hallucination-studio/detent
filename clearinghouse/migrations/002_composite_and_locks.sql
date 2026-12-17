ALTER TABLE ledger_heads
  ADD COLUMN policy_epoch BIGINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN policy_digest BINARY(32) NULL;

ALTER TABLE grants
  ADD COLUMN policy_epoch BIGINT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN approval_note_ref VARBINARY(256) NULL,
  ADD COLUMN steps_json VARBINARY(16384) NULL,
  ADD UNIQUE KEY unique_approval_note_ref (approval_note_ref);

ALTER TABLE effect_attempts
  ADD COLUMN step_ordinal INT UNSIGNED NOT NULL DEFAULT 0,
  ADD COLUMN business_key VARBINARY(512) NULL,
  ADD COLUMN intent_digest VARBINARY(64) NULL,
  ADD COLUMN resource_keys_json VARBINARY(8192) NULL,
  ADD COLUMN active_business_key VARBINARY(512) GENERATED ALWAYS AS
    (CASE WHEN state IN ('PROVEN_NO_EFFECT', 'ABORTED') THEN NULL ELSE business_key END) STORED,
  ADD UNIQUE KEY active_business (active_business_key);

CREATE TABLE IF NOT EXISTS dsh_unit (
  tenant CHAR(64) CHARACTER SET ascii NOT NULL,
  unit_name VARBINARY(128) NOT NULL,
  version INT UNSIGNED NOT NULL,
  PRIMARY KEY (tenant, unit_name)
) ENGINE=InnoDB COMMENT='detent:2';

CREATE TABLE IF NOT EXISTS dsh_kv (
  tenant CHAR(64) CHARACTER SET ascii NOT NULL,
  unit_name VARBINARY(128) NOT NULL,
  bucket VARBINARY(128) NOT NULL,
  record_key VARBINARY(2048) NOT NULL,
  payload JSON NOT NULL,
  PRIMARY KEY (tenant, unit_name, bucket, record_key)
) ENGINE=InnoDB COMMENT='detent:2';

CREATE TABLE IF NOT EXISTS dsh_session (
  tenant CHAR(64) CHARACTER SET ascii NOT NULL,
  session_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  header JSON NOT NULL,
  next_seq INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant, session_id)
) ENGINE=InnoDB COMMENT='detent:2';

CREATE TABLE IF NOT EXISTS dsh_event (
  tenant CHAR(64) CHARACTER SET ascii NOT NULL,
  session_id VARCHAR(128) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
  seq INT UNSIGNED NOT NULL,
  payload JSON NOT NULL,
  PRIMARY KEY (tenant, session_id, seq)
) ENGINE=InnoDB COMMENT='detent:2';

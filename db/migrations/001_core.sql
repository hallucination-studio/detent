CREATE TABLE IF NOT EXISTS ingress_event (
 id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
 installation_id VARCHAR(128) NOT NULL, project_id BIGINT UNSIGNED NOT NULL,
 instance_id VARCHAR(191) NOT NULL, project_key VARCHAR(191) NOT NULL,
 dedup_key BINARY(32) NOT NULL, body_digest BINARY(32) NOT NULL,
 kind VARCHAR(32) NOT NULL, origin VARCHAR(32) NOT NULL, actor_id BIGINT UNSIGNED,
 payload JSON NOT NULL, conflicted BOOLEAN NOT NULL DEFAULT FALSE,
 state ENUM('pending','ignored','queued','processed','dead','needs_review') NOT NULL DEFAULT 'pending',
 reason VARCHAR(64), policy_sha VARCHAR(128), attempts INT UNSIGNED NOT NULL DEFAULT 0,
 received_at DATETIME(6) NOT NULL, available_at DATETIME(6) NOT NULL,
 UNIQUE (installation_id, project_id, dedup_key),
 KEY pending (state,available_at,id), KEY ordering (instance_id,project_id,state,id), KEY retention (received_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin COMMENT='detent:1';

CREATE TABLE IF NOT EXISTS thread_route (
 id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
 instance_id VARCHAR(191) NOT NULL, project_id BIGINT UNSIGNED NOT NULL, project_key VARCHAR(191) NOT NULL,
 route_kind ENUM('issue','mr','discussion','im','ops') NOT NULL, thread_key VARBINARY(191) NOT NULL,
 session_id BINARY(16) NOT NULL UNIQUE, reply_binding JSON, classification VARCHAR(64) NOT NULL,
 owner_boot_id VARCHAR(128), epoch BIGINT UNSIGNED NOT NULL DEFAULT 0,
 lease_until DATETIME(6), ready_at DATETIME(6), active_batch BINARY(16),
 UNIQUE (instance_id,project_id,route_kind,thread_key), KEY ready (ready_at,id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin COMMENT='detent:1';

CREATE TABLE IF NOT EXISTS wake_delivery (
 route_id BIGINT UNSIGNED NOT NULL, event_id BIGINT UNSIGNED NOT NULL UNIQUE,
 state ENUM('queued','claimed','delivered','processed','dead','needs_review') NOT NULL DEFAULT 'queued',
 batch_id BINARY(16), admission_sha VARCHAR(128), attempts INT UNSIGNED NOT NULL DEFAULT 0,
 available_at DATETIME(6) NOT NULL, coalesce_key BINARY(32),
 message_id VARCHAR(191) UNIQUE, serialized_message JSON, recovery JSON,
 outcome ENUM('done','blocked','retryable','needs_review'), mutation_key BINARY(32),
 PRIMARY KEY(route_id,event_id), KEY fifo(route_id,state,event_id), KEY members(batch_id,event_id),
 FOREIGN KEY(route_id) REFERENCES thread_route(id), FOREIGN KEY(event_id) REFERENCES ingress_event(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin COMMENT='detent:1';

CREATE TABLE IF NOT EXISTS dsh_session (
 session_id BINARY(16) PRIMARY KEY, route_id BIGINT UNSIGNED NOT NULL,
 project_id BIGINT UNSIGNED NOT NULL, project_key VARCHAR(191) NOT NULL,
 parent_id BINARY(16), header JSON NOT NULL, inherited_count INT NOT NULL DEFAULT 0 CHECK(inherited_count=0),
 next_seq BIGINT UNSIGNED NOT NULL DEFAULT 0, writer_id BINARY(16), writer_epoch BIGINT UNSIGNED,
 KEY tenant(project_id,session_id), FOREIGN KEY(route_id) REFERENCES thread_route(id),
 FOREIGN KEY(parent_id) REFERENCES dsh_session(session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin COMMENT='detent:1';

CREATE TABLE IF NOT EXISTS dsh_event (
 session_id BINARY(16) NOT NULL, seq BIGINT UNSIGNED NOT NULL, payload JSON NOT NULL,
 PRIMARY KEY(session_id,seq), FOREIGN KEY(session_id) REFERENCES dsh_session(session_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin COMMENT='detent:1';

CREATE TABLE IF NOT EXISTS hub_revision (
 hub_id VARCHAR(191) NOT NULL, project_key VARCHAR(191) NOT NULL,
 commit_sha VARCHAR(128) NOT NULL, descriptor JSON, active_sha VARCHAR(128),
 generation BIGINT UNSIGNED NOT NULL DEFAULT 0, rejection VARCHAR(64), updated_at DATETIME(6) NOT NULL,
 PRIMARY KEY(hub_id,project_key,commit_sha)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin COMMENT='detent:1';

CREATE TABLE IF NOT EXISTS repair_attempt (
 instance_id VARCHAR(191) NOT NULL, project_id BIGINT UNSIGNED NOT NULL, mr_iid BIGINT UNSIGNED NOT NULL,
 incident_generation VARCHAR(128) NOT NULL, slot TINYINT UNSIGNED NOT NULL CHECK(slot BETWEEN 1 AND 3),
 route_id BIGINT UNSIGNED NOT NULL, epoch BIGINT UNSIGNED NOT NULL,
 starting_sha VARCHAR(64) NOT NULL, resulting_sha VARCHAR(64),
 state ENUM('in_flight','confirmed','needs_review') NOT NULL, reserved_at DATETIME(6) NOT NULL,
 PRIMARY KEY(instance_id,project_id,mr_iid,incident_generation,slot),
 UNIQUE(instance_id,project_id,mr_iid,incident_generation,starting_sha),
 FOREIGN KEY(route_id) REFERENCES thread_route(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin COMMENT='detent:1';

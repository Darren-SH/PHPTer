-- One credential per app that sends logs to the hub. The secret is stored only as a hash.
CREATE TABLE log_sources (
  id           VARCHAR(64) PRIMARY KEY,
  name         VARCHAR(64) NOT NULL UNIQUE,
  secret_hash  VARCHAR(128) NOT NULL,
  enabled      TINYINT(1) NOT NULL DEFAULT 1,
  created_t    BIGINT NOT NULL,
  last_seen_t  BIGINT NULL,
  deleted_at   BIGINT NULL
) ENGINE=InnoDB;

-- Events already received, by source and event id. A retry of a received event is counted as a duplicate.
CREATE TABLE log_ingested (
  source_id  VARCHAR(64) NOT NULL,
  eid        VARCHAR(64) NOT NULL,
  received_t BIGINT NOT NULL,
  PRIMARY KEY (source_id, eid),
  INDEX ix_log_ingested_received (received_t)
) ENGINE=InnoDB;

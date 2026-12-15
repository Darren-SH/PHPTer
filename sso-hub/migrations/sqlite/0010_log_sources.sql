-- One credential per app that sends logs to the hub. The secret is stored only as a hash.
CREATE TABLE log_sources (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL UNIQUE,
  secret_hash  TEXT NOT NULL,
  enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_t    INTEGER NOT NULL,
  last_seen_t  INTEGER,
  deleted_at   INTEGER
) STRICT;

-- Events already received, by source and event id. A retry of a received event is counted as a duplicate.
CREATE TABLE log_ingested (
  source_id  TEXT NOT NULL,
  eid        TEXT NOT NULL,
  received_t INTEGER NOT NULL,
  PRIMARY KEY (source_id, eid)
) STRICT;
CREATE INDEX ix_log_ingested_received ON log_ingested(received_t);

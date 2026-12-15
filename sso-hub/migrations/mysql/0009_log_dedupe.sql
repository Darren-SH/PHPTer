-- Repeats of the same error are collapsed into one row: count is how many times it happened, last_t the latest time.
-- dedupe_key is a hash of the app, exception, location and message, so the same error never gets a second row.
ALTER TABLE log_events
  ADD COLUMN count INT NOT NULL DEFAULT 1,
  ADD COLUMN last_t BIGINT NULL,
  ADD COLUMN dedupe_key VARCHAR(64) NULL,
  ADD UNIQUE INDEX ux_log_events_dedupe (dedupe_key),
  ADD INDEX ix_log_events_app_last (app, last_t);
UPDATE log_events SET last_t = t WHERE last_t IS NULL;

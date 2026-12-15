-- Repeats of the same error are collapsed into one row: count is how many times it happened, last_t the latest time.
-- dedupe_key is a hash of the app, exception, location and message, so the same error never gets a second row.
ALTER TABLE log_events ADD COLUMN count INTEGER NOT NULL DEFAULT 1;
ALTER TABLE log_events ADD COLUMN last_t INTEGER;
ALTER TABLE log_events ADD COLUMN dedupe_key TEXT;
UPDATE log_events SET last_t = t WHERE last_t IS NULL;
CREATE UNIQUE INDEX ux_log_events_dedupe ON log_events(dedupe_key);
CREATE INDEX ix_log_events_app_last ON log_events(app, last_t);

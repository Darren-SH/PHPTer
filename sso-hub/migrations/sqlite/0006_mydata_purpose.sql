-- The phone tap can now carry the My Data backup purpose ('mydata'). SQLite cannot change a CHECK constraint, so the
-- table is rebuilt. Nothing references proxy_taps, and existing rows keep their values.
CREATE TABLE proxy_taps_new (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  purpose    TEXT NOT NULL CHECK (purpose IN ('backup', 'vault', 'mydata')),
  blob       TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
) STRICT;
INSERT INTO proxy_taps_new (id, user_id, purpose, blob, created_at, expires_at, used_at)
  SELECT id, user_id, purpose, blob, created_at, expires_at, used_at FROM proxy_taps;
DROP TABLE proxy_taps;
ALTER TABLE proxy_taps_new RENAME TO proxy_taps;
CREATE INDEX ix_proxy_taps_user ON proxy_taps(user_id, created_at);

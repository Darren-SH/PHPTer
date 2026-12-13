-- Keys written onto tags ahead of time by a hub admin. A person claims one on first use by giving a name.
CREATE TABLE preloaded_keys (
  id              TEXT PRIMARY KEY,
  website_id      TEXT NOT NULL REFERENCES websites(id),
  tag_pepper_kid  TEXT NOT NULL,
  tag_secret_hash TEXT NOT NULL UNIQUE,
  created_at      INTEGER NOT NULL,
  claimed_at      INTEGER,
  revoked_at      INTEGER,
  user_id         TEXT REFERENCES users(id)
) STRICT;

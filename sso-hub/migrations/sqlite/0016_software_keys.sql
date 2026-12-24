-- Software keys: a folder may hold software keys, and a vault entry may be one.
-- SQLite cannot change a CHECK constraint, so both tables are rebuilt. The rows are copied across unchanged.
-- my_data_items refers to itself (parent_id), so its foreign key checks are deferred to COMMIT.

PRAGMA defer_foreign_keys = ON;

-- my_data_items
ALTER TABLE my_data_items RENAME TO my_data_items_old;
CREATE TABLE my_data_items (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  parent_id   TEXT REFERENCES my_data_items(id),
  kind        TEXT NOT NULL CHECK (kind IN ('folder', 'file')),
  meta_iv     TEXT NOT NULL,
  meta_ct     TEXT NOT NULL,
  body_iv     TEXT,
  body_ct     TEXT,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  contains    TEXT NOT NULL DEFAULT 'any' CHECK (contains IN ('any', 'password', 'apikey', 'otp', 'ssh', 'txt', 'md', 'software')),
  file_type   TEXT NOT NULL DEFAULT 'other' CHECK (file_type IN ('txt', 'md', 'other'))
) STRICT;
INSERT INTO my_data_items (id, user_id, parent_id, kind, meta_iv, meta_ct, body_iv, body_ct, created_at, updated_at, contains, file_type)
  SELECT id, user_id, parent_id, kind, meta_iv, meta_ct, body_iv, body_ct, created_at, updated_at, contains, file_type FROM my_data_items_old;
DROP TABLE my_data_items_old;
CREATE INDEX ix_my_data_parent ON my_data_items(user_id, parent_id);

-- vault_entries
ALTER TABLE vault_entries RENAME TO vault_entries_old;
CREATE TABLE vault_entries (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  iv          TEXT NOT NULL,
  ct          TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  parent_id   TEXT,
  api_key     INTEGER NOT NULL DEFAULT 0 CHECK (api_key IN (0, 1)),
  expires_on  TEXT CHECK (
    expires_on IS NULL OR (length(expires_on) = 10 AND expires_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
  ),
  item_type   TEXT NOT NULL DEFAULT 'password' CHECK (item_type IN ('password', 'apikey', 'otp', 'software'))
) STRICT;
INSERT INTO vault_entries (id, user_id, iv, ct, created_at, updated_at, parent_id, api_key, expires_on, item_type)
  SELECT id, user_id, iv, ct, created_at, updated_at, parent_id, api_key, expires_on, item_type FROM vault_entries_old;
DROP TABLE vault_entries_old;
CREATE INDEX ix_vault_entries_user ON vault_entries(user_id, created_at);
CREATE INDEX ix_vault_entries_parent ON vault_entries(user_id, parent_id);

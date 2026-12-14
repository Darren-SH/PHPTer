-- My Data: folders and files under each user's home. Names, notes, sizes and contents are sealed in the browser with the
-- vault key. The server keeps only ids, the parent folder, the kind and the times. The body (contents) is a separate
-- ciphertext, fetched only when a file's dialogue opens.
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
  updated_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_my_data_parent ON my_data_items(user_id, parent_id);

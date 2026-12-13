-- SSH key vault. Name and public key are plain text; the private key is sealed in the browser (AES-GCM) with the vault key.
CREATE TABLE ssh_keys (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  name        TEXT NOT NULL,
  public_key  TEXT NOT NULL,
  iv          TEXT NOT NULL,
  ct          TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
) STRICT;
CREATE INDEX ix_ssh_keys_user ON ssh_keys(user_id, created_at);

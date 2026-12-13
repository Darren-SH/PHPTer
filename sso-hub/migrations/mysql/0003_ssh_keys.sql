-- SSH key vault. Name and public key are plain text; the private key is sealed in the browser (AES-GCM) with the vault key.
CREATE TABLE ssh_keys (
  id          CHAR(43) NOT NULL PRIMARY KEY,
  user_id     CHAR(43) NOT NULL,
  name        VARCHAR(120) NOT NULL,
  public_key  TEXT NOT NULL,
  iv          VARCHAR(64) NOT NULL,
  ct          MEDIUMTEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  CONSTRAINT fk_ssh_keys_user FOREIGN KEY (user_id) REFERENCES users(id),
  INDEX ix_ssh_keys_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

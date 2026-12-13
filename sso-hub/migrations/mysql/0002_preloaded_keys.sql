-- Keys written onto tags ahead of time by a hub admin. A person claims one on first use by giving a name.
CREATE TABLE preloaded_keys (
  id              CHAR(43) NOT NULL PRIMARY KEY,
  website_id      CHAR(43) NOT NULL,
  tag_pepper_kid  CHAR(2) NOT NULL,
  tag_secret_hash CHAR(64) NOT NULL UNIQUE,
  created_at      BIGINT NOT NULL,
  claimed_at      BIGINT NULL,
  revoked_at      BIGINT NULL,
  user_id         CHAR(43) NULL,
  CONSTRAINT fk_preloaded_website FOREIGN KEY (website_id) REFERENCES websites(id),
  CONSTRAINT fk_preloaded_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

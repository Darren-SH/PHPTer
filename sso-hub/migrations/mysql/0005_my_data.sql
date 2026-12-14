-- My Data: folders and files under each user's home. Names, notes, sizes and contents are sealed in the browser with the
-- vault key. The server keeps only ids, the parent folder, the kind and the times. The body (contents) is a separate
-- ciphertext, fetched only when a file's dialogue opens.
CREATE TABLE my_data_items (
  id          VARCHAR(64) NOT NULL PRIMARY KEY,
  user_id     VARCHAR(64) NOT NULL,
  parent_id   VARCHAR(64) NULL,
  kind        VARCHAR(8) NOT NULL,
  meta_iv     VARCHAR(32) NOT NULL,
  meta_ct     MEDIUMTEXT NOT NULL,
  body_iv     VARCHAR(32) NULL,
  body_ct     MEDIUMTEXT NULL,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  CONSTRAINT ck_my_data_kind CHECK (kind IN ('folder', 'file')),
  CONSTRAINT fk_my_data_user FOREIGN KEY (user_id) REFERENCES users (id),
  CONSTRAINT fk_my_data_parent FOREIGN KEY (parent_id) REFERENCES my_data_items (id),
  INDEX ix_my_data_parent (user_id, parent_id)
);

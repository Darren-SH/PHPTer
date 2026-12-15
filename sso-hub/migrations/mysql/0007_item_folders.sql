-- Passwords and SSH keys can sit in a My Data folder. NULL means the root, as before.
-- No foreign key: the store checks the parent is a folder the same user owns, and deleting a folder removes its contents.
ALTER TABLE vault_entries ADD COLUMN parent_id VARCHAR(64) NULL, ADD INDEX ix_vault_entries_parent (user_id, parent_id);
ALTER TABLE ssh_keys ADD COLUMN parent_id VARCHAR(64) NULL, ADD INDEX ix_ssh_keys_parent (user_id, parent_id);

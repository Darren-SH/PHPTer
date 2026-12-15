-- Passwords and SSH keys can sit in a My Data folder. NULL means the root, as before.
-- No foreign key: the store checks the parent is a folder the same user owns, and deleting a folder removes its contents.
ALTER TABLE vault_entries ADD COLUMN parent_id TEXT;
ALTER TABLE ssh_keys ADD COLUMN parent_id TEXT;
CREATE INDEX ix_vault_entries_parent ON vault_entries(user_id, parent_id);
CREATE INDEX ix_ssh_keys_parent ON ssh_keys(user_id, parent_id);

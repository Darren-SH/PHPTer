-- The default folders an invite was sent with: a snapshot of {name, contains} as JSON. NULL means the invite had none.
-- defaults_applied becomes 1 once the new account's browser has created those folders in its vault.
ALTER TABLE registration_invites ADD COLUMN default_folders TEXT NULL, ADD COLUMN defaults_applied TINYINT(1) NOT NULL DEFAULT 0;

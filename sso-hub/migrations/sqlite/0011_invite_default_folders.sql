-- The default folders an invite was sent with: a snapshot of {name, contains} as JSON. NULL means the invite had none.
-- defaults_applied becomes 1 once the new account's browser has created those folders in its vault.
ALTER TABLE registration_invites ADD COLUMN default_folders TEXT;
ALTER TABLE registration_invites ADD COLUMN defaults_applied INTEGER NOT NULL DEFAULT 0 CHECK (defaults_applied IN (0, 1));

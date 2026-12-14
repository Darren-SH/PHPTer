-- Dedicated backup keys: a user marked as a backup key may authorise a backup started by another signed-in admin
-- with a phone tap. Set by the operator (bin/user-admin.php --backup-key); off for everyone else.
ALTER TABLE users ADD COLUMN backup_key TINYINT(1) NOT NULL DEFAULT 0;

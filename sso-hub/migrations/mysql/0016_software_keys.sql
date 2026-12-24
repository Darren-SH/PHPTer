-- Software keys: MySQL has no CHECK on these columns (0015), and VARCHAR(16) holds 'software'. Nothing to widen.
-- The statement keeps this file in step with the SQLite 0016 file; it does not change any data.
ALTER TABLE vault_entries MODIFY item_type VARCHAR(16) NOT NULL DEFAULT 'password';

-- API keys are vault entries with a flag and an expiry date. Both are plain values, not sealed, because the hub needs
-- the expiry later. The secret itself (the key, its name and notes) stays sealed in the browser.
-- expires_on is a calendar date, or NULL for no expiry.
ALTER TABLE vault_entries ADD COLUMN api_key TINYINT(1) NOT NULL DEFAULT 0, ADD COLUMN expires_on DATE NULL;

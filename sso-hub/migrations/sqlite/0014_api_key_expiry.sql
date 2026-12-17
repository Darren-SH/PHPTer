-- API keys are vault entries with a flag and an expiry date. Both are plain values, not sealed, because the hub needs
-- the expiry later. The secret itself (the key, its name and notes) stays sealed in the browser.
-- expires_on is a calendar date (YYYY-MM-DD), or NULL for no expiry.
ALTER TABLE vault_entries ADD COLUMN api_key INTEGER NOT NULL DEFAULT 0 CHECK (api_key IN (0, 1));
ALTER TABLE vault_entries ADD COLUMN expires_on TEXT CHECK (
  expires_on IS NULL OR (length(expires_on) = 10 AND expires_on GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]')
);

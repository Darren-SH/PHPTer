-- Folder and item types are plain values, not sealed, so the hub can refuse a password in an OTP folder.
-- The names are the type only; the item's name and contents stay sealed in the browser.
-- A folder's contains is any|password|apikey|otp|ssh|txt|md. A file's file_type is txt|md|other.
-- A vault entry's item_type is password|apikey|otp. Existing rows get the defaults, and the browser declares the real
-- types the next time it loads them.
ALTER TABLE my_data_items ADD COLUMN contains VARCHAR(16) NOT NULL DEFAULT 'any', ADD COLUMN file_type VARCHAR(8) NOT NULL DEFAULT 'other';
ALTER TABLE vault_entries ADD COLUMN item_type VARCHAR(16) NOT NULL DEFAULT 'password';
UPDATE vault_entries SET item_type = 'apikey' WHERE api_key = 1;

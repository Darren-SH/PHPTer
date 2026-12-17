-- Folder and item types are plain values, not sealed, so the hub can refuse a password in an OTP folder.
-- The names are the type only; the item's name and contents stay sealed in the browser.
-- A folder's contains is any|password|apikey|otp|ssh|txt|md. A file's file_type is txt|md|other.
-- A vault entry's item_type is password|apikey|otp. Existing rows get the defaults, and the browser declares the real
-- types the next time it loads them.
ALTER TABLE my_data_items ADD COLUMN contains TEXT NOT NULL DEFAULT 'any' CHECK (contains IN ('any', 'password', 'apikey', 'otp', 'ssh', 'txt', 'md'));
ALTER TABLE my_data_items ADD COLUMN file_type TEXT NOT NULL DEFAULT 'other' CHECK (file_type IN ('txt', 'md', 'other'));
ALTER TABLE vault_entries ADD COLUMN item_type TEXT NOT NULL DEFAULT 'password' CHECK (item_type IN ('password', 'apikey', 'otp'));
UPDATE vault_entries SET item_type = 'apikey' WHERE api_key = 1;

-- SSO hub schema, SQLite dialect: baseline for the first public release.
-- Replaces the unreleased numbered migrations 0001 to 0013. Timestamps are epoch milliseconds.
-- IDs are random base64url strings. Tables use STRICT except site_opens and sign_in_expectations.
-- Design: docs/SSO_HUB_DESIGN.md §3.

CREATE TABLE websites (
  id               TEXT PRIMARY KEY,
  name             TEXT NOT NULL,
  secret_hash      TEXT NOT NULL,
  return_urls      TEXT NOT NULL,
  can_create_users INTEGER NOT NULL DEFAULT 0 CHECK (can_create_users IN (0, 1)),
  created_at       INTEGER NOT NULL,
  deleted_at       INTEGER,
  start_url        TEXT,
  home_url         TEXT
) STRICT;

CREATE TABLE users (
  id                 TEXT PRIMARY KEY,
  username           TEXT NOT NULL,
  username_norm      TEXT NOT NULL UNIQUE,
  website_id         TEXT NOT NULL REFERENCES websites(id),
  tag_format_version INTEGER NOT NULL,
  tag_model          TEXT NOT NULL CHECK (tag_model IN ('NTAG213', 'NTAG215', 'NTAG216')),
  tag_pepper_kid     TEXT NOT NULL,
  tag_secret_hash    TEXT NOT NULL UNIQUE,
  created_at         INTEGER NOT NULL,
  deleted_at         INTEGER,
  is_admin           INTEGER NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1))
) STRICT;

CREATE TABLE user_websites (
  user_id    TEXT NOT NULL REFERENCES users(id),
  website_id TEXT NOT NULL REFERENCES websites(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, website_id)
) STRICT;

CREATE TABLE login_requests (
  id              TEXT PRIMARY KEY,
  website_id      TEXT REFERENCES websites(id),
  return_url      TEXT,
  state           TEXT,
  method          TEXT NOT NULL CHECK (method IN ('nfc', 'qr')),
  poll_token_hash TEXT,
  status          TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'used', 'expired')),
  user_id         TEXT REFERENCES users(id),
  code_hash       TEXT,
  created_at      INTEGER NOT NULL,
  expires_at      INTEGER NOT NULL,
  completed_at    INTEGER,
  check_code      TEXT
) STRICT;

CREATE INDEX ix_login_requests_expires ON login_requests(expires_at);

CREATE TABLE sign_in_expectations (
  id_hash     TEXT PRIMARY KEY,
  request_id  TEXT NOT NULL REFERENCES login_requests(id),
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE INDEX ix_sign_in_expectations_expires ON sign_in_expectations(expires_at);

CREATE TABLE hub_sessions (
  id_hash    TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
) STRICT;

CREATE INDEX ix_hub_sessions_user ON hub_sessions(user_id);

-- Fixed-window rate limit counters (design §7). bucket_key includes the window index.
CREATE TABLE rate_limits (
  bucket_key   TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL
) STRICT;

-- Registration invites created by websites with can_create_users (design §6.5).
-- Only the SHA-256 of the token is stored. A row is single use: used_at and user_id are set on completion.
CREATE TABLE registration_invites (
  token_hash    TEXT PRIMARY KEY,
  website_id    TEXT NOT NULL REFERENCES websites(id),
  username      TEXT NOT NULL,
  username_norm TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  used_at       INTEGER,
  user_id       TEXT REFERENCES users(id)
) STRICT;

CREATE INDEX ix_registration_invites_username ON registration_invites(username_norm);

-- Password vault (design §12). The server stores ciphertext only. Keys are derived in the browser from the tag.
CREATE TABLE vault_meta (
  user_id    TEXT PRIMARY KEY REFERENCES users(id),
  check_iv   TEXT NOT NULL,
  check_ct   TEXT NOT NULL,
  created_at INTEGER NOT NULL
) STRICT;

CREATE TABLE vault_entries (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  iv         TEXT NOT NULL,
  ct         TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;

CREATE INDEX ix_vault_entries_user ON vault_entries(user_id, created_at);

-- Tap by proxy (design §13): a PC asks for a key, a phone taps the tag and returns the key encrypted to a key only the PC has.
CREATE TABLE proxy_taps (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id),
  purpose    TEXT NOT NULL CHECK (purpose IN ('backup', 'vault')),
  blob       TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
) STRICT;

CREATE INDEX ix_proxy_taps_user ON proxy_taps(user_id, created_at);

-- Short-lived "open" records: a click on a site button, valid for two minutes and for one sign-in.
CREATE TABLE site_opens (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id),
  website_id  TEXT NOT NULL REFERENCES websites(id),
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);

CREATE INDEX ix_site_opens_expires ON site_opens(expires_at);

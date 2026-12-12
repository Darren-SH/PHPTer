-- SSO hub schema, MySQL 8.4 dialect: baseline for the first public release.
-- Replaces the unreleased numbered migrations 0001 to 0013 (same tables as migrations/sqlite/0001_baseline.sql).
-- Timestamps are BIGINT epoch milliseconds. IDs are CHAR(43) base64url strings.
-- Design: docs/SSO_HUB_DESIGN.md §3.

CREATE TABLE websites (
  id               CHAR(43) NOT NULL PRIMARY KEY,
  name             VARCHAR(255) NOT NULL,
  secret_hash      CHAR(64) NOT NULL,
  return_urls      TEXT NOT NULL,
  can_create_users TINYINT(1) NOT NULL DEFAULT 0,
  created_at       BIGINT NOT NULL,
  deleted_at       BIGINT NULL,
  start_url        VARCHAR(2048) NULL,
  home_url         VARCHAR(2048) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE users (
  id                 CHAR(43) NOT NULL PRIMARY KEY,
  username           VARCHAR(255) NOT NULL,
  username_norm      VARCHAR(255) NOT NULL UNIQUE,
  website_id         CHAR(43) NOT NULL,
  tag_format_version INT NOT NULL,
  tag_model          VARCHAR(16) NOT NULL,
  tag_pepper_kid     CHAR(2) NOT NULL,
  tag_secret_hash    CHAR(64) NOT NULL UNIQUE,
  created_at         BIGINT NOT NULL,
  deleted_at         BIGINT NULL,
  is_admin           TINYINT(1) NOT NULL DEFAULT 0,
  CONSTRAINT fk_users_website FOREIGN KEY (website_id) REFERENCES websites(id),
  CONSTRAINT ck_users_model CHECK (tag_model IN ('NTAG213', 'NTAG215', 'NTAG216'))
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE user_websites (
  user_id    CHAR(43) NOT NULL,
  website_id CHAR(43) NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, website_id),
  CONSTRAINT fk_user_websites_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_user_websites_site FOREIGN KEY (website_id) REFERENCES websites(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE login_requests (
  id              CHAR(43) NOT NULL PRIMARY KEY,
  website_id      CHAR(43) NULL,
  return_url      TEXT NULL,
  state           VARCHAR(255) NULL,
  method          VARCHAR(8) NOT NULL,
  poll_token_hash CHAR(64) NULL,
  status          VARCHAR(16) NOT NULL,
  user_id         CHAR(43) NULL,
  code_hash       CHAR(64) NULL,
  created_at      BIGINT NOT NULL,
  expires_at      BIGINT NOT NULL,
  completed_at    BIGINT NULL,
  check_code      VARCHAR(4) NULL,
  CONSTRAINT fk_login_requests_website FOREIGN KEY (website_id) REFERENCES websites(id),
  CONSTRAINT fk_login_requests_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT ck_login_requests_method CHECK (method IN ('nfc', 'qr')),
  CONSTRAINT ck_login_requests_status CHECK (status IN ('pending', 'approved', 'used', 'expired')),
  INDEX ix_login_requests_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE sign_in_expectations (
  id_hash     CHAR(64) NOT NULL PRIMARY KEY,
  request_id  CHAR(43) NOT NULL,
  created_at  BIGINT NOT NULL,
  expires_at  BIGINT NOT NULL,
  CONSTRAINT fk_sign_in_expectations_request FOREIGN KEY (request_id) REFERENCES login_requests(id),
  INDEX ix_sign_in_expectations_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE hub_sessions (
  id_hash    CHAR(64) NOT NULL PRIMARY KEY,
  user_id    CHAR(43) NOT NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  CONSTRAINT fk_hub_sessions_user FOREIGN KEY (user_id) REFERENCES users(id),
  INDEX ix_hub_sessions_user (user_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Fixed-window rate limit counters (design §7). bucket_key includes the window index.
CREATE TABLE rate_limits (
  bucket_key   VARCHAR(255) NOT NULL PRIMARY KEY,
  window_start BIGINT NOT NULL,
  `count`      INT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Registration invites created by websites with can_create_users (design §6.5).
-- Only the SHA-256 of the token is stored. A row is single use: used_at and user_id are set on completion.
CREATE TABLE registration_invites (
  token_hash    CHAR(64) NOT NULL PRIMARY KEY,
  website_id    CHAR(43) NOT NULL,
  username      VARCHAR(255) NOT NULL,
  username_norm VARCHAR(255) NOT NULL,
  created_at    BIGINT NOT NULL,
  expires_at    BIGINT NOT NULL,
  used_at       BIGINT NULL,
  user_id       CHAR(43) NULL,
  CONSTRAINT fk_invites_website FOREIGN KEY (website_id) REFERENCES websites(id),
  CONSTRAINT fk_invites_user FOREIGN KEY (user_id) REFERENCES users(id),
  INDEX ix_registration_invites_username (username_norm)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Password vault (design §12). The server stores ciphertext only. Keys are derived in the browser from the tag.
CREATE TABLE vault_meta (
  user_id    CHAR(43) NOT NULL PRIMARY KEY,
  check_iv   VARCHAR(32) NOT NULL,
  check_ct   TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  CONSTRAINT fk_vault_meta_user FOREIGN KEY (user_id) REFERENCES users(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE vault_entries (
  id         CHAR(43) NOT NULL PRIMARY KEY,
  user_id    CHAR(43) NOT NULL,
  iv         VARCHAR(32) NOT NULL,
  ct         MEDIUMTEXT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  CONSTRAINT fk_vault_entries_user FOREIGN KEY (user_id) REFERENCES users(id),
  INDEX ix_vault_entries_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Tap by proxy (design §13): a PC asks for a key, a phone taps the tag and returns the key encrypted to a key only the PC has.
CREATE TABLE proxy_taps (
  id         CHAR(22) NOT NULL PRIMARY KEY,
  user_id    CHAR(43) NOT NULL,
  purpose    VARCHAR(16) NOT NULL,
  blob       VARCHAR(512) NULL,
  created_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at    BIGINT NULL,
  CONSTRAINT ck_proxy_taps_purpose CHECK (purpose IN ('backup', 'vault')),
  CONSTRAINT fk_proxy_taps_user FOREIGN KEY (user_id) REFERENCES users(id),
  INDEX ix_proxy_taps_user (user_id, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Short-lived "open" records: a click on a site button, valid for two minutes and for one sign-in.
CREATE TABLE site_opens (
  id          CHAR(43) NOT NULL PRIMARY KEY,
  user_id     CHAR(43) NOT NULL,
  website_id  CHAR(43) NOT NULL,
  expires_at  BIGINT NOT NULL,
  used_at     BIGINT NULL,
  CONSTRAINT fk_site_opens_user FOREIGN KEY (user_id) REFERENCES users(id),
  CONSTRAINT fk_site_opens_website FOREIGN KEY (website_id) REFERENCES websites(id),
  INDEX ix_site_opens_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

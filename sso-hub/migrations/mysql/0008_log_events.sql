-- A copy of unhandled hub errors, for the admin log browser. Kept until an admin clears it.
-- Messages are fixed text; only the exception class and location are kept. Never bodies, passwords, tokens or cookies.
CREATE TABLE log_events (
  id    VARCHAR(64) NOT NULL PRIMARY KEY,
  t     BIGINT NOT NULL,
  level VARCHAR(8) NOT NULL,
  app   VARCHAR(64) NOT NULL,
  req   VARCHAR(64) NULL,
  op    VARCHAR(120) NULL,
  exc   VARCHAR(200) NULL,
  msg   VARCHAR(500) NOT NULL,
  at    VARCHAR(200) NULL,
  INDEX ix_log_events_app_t (app, t),
  INDEX ix_log_events_t (t)
);

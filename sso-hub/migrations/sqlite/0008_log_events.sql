-- A copy of unhandled hub errors, for the admin log browser. Kept until an admin clears it.
-- Messages are fixed text; only the exception class and location are kept. Never bodies, passwords, tokens or cookies.
CREATE TABLE log_events (
  id    TEXT PRIMARY KEY,
  t     INTEGER NOT NULL,
  level TEXT NOT NULL,
  app   TEXT NOT NULL,
  req   TEXT,
  op    TEXT,
  exc   TEXT,
  msg   TEXT NOT NULL,
  at    TEXT
) STRICT;
CREATE INDEX ix_log_events_app_t ON log_events(app, t);
CREATE INDEX ix_log_events_t ON log_events(t);

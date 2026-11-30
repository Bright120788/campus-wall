CREATE TABLE admin_sessions (token TEXT PRIMARY KEY, expires INTEGER NOT NULL);
CREATE INDEX admin_sessions_expiry ON admin_sessions(expires);

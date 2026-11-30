ALTER TABLE admin_sessions ADD COLUMN delegate TEXT;
CREATE INDEX admin_sessions_delegate ON admin_sessions(delegate);
CREATE TABLE revoked_admins (
  student TEXT PRIMARY KEY,
  revoked_at INTEGER NOT NULL
);
CREATE TABLE admin_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  delegate TEXT NOT NULL,
  from_owner INTEGER NOT NULL CHECK(from_owner IN (0,1)),
  body TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX admin_messages_delegate ON admin_messages(delegate, id DESC);

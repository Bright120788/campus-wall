CREATE TABLE support_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread INTEGER NOT NULL REFERENCES support(id) ON DELETE CASCADE,
  from_admin INTEGER NOT NULL CHECK(from_admin IN (0,1)),
  body TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX support_messages_thread ON support_messages(thread, id DESC);

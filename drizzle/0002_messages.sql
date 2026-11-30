CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender TEXT NOT NULL REFERENCES roster(student),
  recipient TEXT NOT NULL REFERENCES roster(student),
  body TEXT NOT NULL,
  created INTEGER NOT NULL,
  CHECK(sender <> recipient)
);
CREATE INDEX messages_sender ON messages(sender, id DESC);
CREATE INDEX messages_recipient ON messages(recipient, id DESC);

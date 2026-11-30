CREATE TABLE support (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student TEXT NOT NULL REFERENCES roster(student),
  kind TEXT NOT NULL CHECK(kind IN ('feedback','admin_message')),
  body TEXT NOT NULL,
  created INTEGER NOT NULL,
  reply TEXT
);
CREATE INDEX support_student ON support(student, id DESC);
CREATE INDEX support_rate ON support(student, created);

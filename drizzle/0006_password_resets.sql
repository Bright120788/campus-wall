CREATE TABLE password_resets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  created INTEGER NOT NULL,
  code_hash TEXT,
  expires INTEGER
);

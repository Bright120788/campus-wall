CREATE TABLE roster (student TEXT PRIMARY KEY, name TEXT NOT NULL, password TEXT, nickname TEXT NOT NULL DEFAULT '');
CREATE TABLE sessions (token TEXT PRIMARY KEY, student TEXT NOT NULL REFERENCES roster(student), expires INTEGER NOT NULL);
CREATE INDEX sessions_expiry ON sessions(expires);
CREATE TABLE posts (id INTEGER PRIMARY KEY AUTOINCREMENT, student TEXT NOT NULL REFERENCES roster(student), anonymous INTEGER NOT NULL CHECK(anonymous IN (0,1)), body TEXT NOT NULL, category TEXT NOT NULL, created INTEGER NOT NULL);
CREATE TABLE attempts (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE INDEX attempts_expiry ON attempts(expires);

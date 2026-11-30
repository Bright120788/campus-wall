CREATE TABLE IF NOT EXISTS staff_credentials (
  role TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  updated INTEGER NOT NULL
);

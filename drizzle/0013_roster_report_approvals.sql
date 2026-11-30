CREATE TABLE roster_report_approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  report_id INTEGER NOT NULL UNIQUE,
  student TEXT NOT NULL,
  name TEXT NOT NULL,
  created INTEGER NOT NULL,
  approved_at INTEGER NOT NULL
);

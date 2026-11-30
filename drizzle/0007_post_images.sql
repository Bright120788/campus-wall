ALTER TABLE posts ADD COLUMN image_key TEXT;
CREATE TABLE stickers (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  student TEXT NOT NULL REFERENCES roster(student),
  image_key TEXT NOT NULL,
  created INTEGER NOT NULL
);
CREATE INDEX stickers_student_created ON stickers(student, created);

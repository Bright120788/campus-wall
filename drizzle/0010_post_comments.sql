ALTER TABLE posts ADD COLUMN public_nickname TEXT;
CREATE TABLE comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  student TEXT NOT NULL REFERENCES roster(student),
  body TEXT NOT NULL,
  identity TEXT NOT NULL CHECK(identity IN ('named','anonymous','nickname')),
  public_nickname TEXT,
  created INTEGER NOT NULL
);
CREATE INDEX comments_post ON comments(post, id DESC);

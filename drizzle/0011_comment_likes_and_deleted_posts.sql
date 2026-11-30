ALTER TABLE posts ADD COLUMN deleted_at INTEGER;
CREATE INDEX posts_visible ON posts(id DESC) WHERE deleted_at IS NULL;
CREATE TABLE comment_likes (
  comment INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  student TEXT NOT NULL REFERENCES roster(student),
  PRIMARY KEY(comment, student)
);

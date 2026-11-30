CREATE TABLE post_likes (
  post INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
  student TEXT NOT NULL REFERENCES roster(student),
  PRIMARY KEY(post, student)
);

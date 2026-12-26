BEGIN;

CREATE TABLE IF NOT EXISTS paper_comments (
  id BIGSERIAL PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  parent_id BIGINT REFERENCES paper_comments(id) ON DELETE CASCADE,
  author_name TEXT NOT NULL
    CHECK (char_length(author_name) BETWEEN 1 AND 120),
  content TEXT NOT NULL
    CHECK (char_length(content) BETWEEN 1 AND 5000),
  likes_count INTEGER NOT NULL DEFAULT 0
    CHECK (likes_count >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS paper_comments_paper_created_idx
  ON paper_comments (paper_id, created_at DESC);

CREATE INDEX IF NOT EXISTS paper_comments_parent_idx
  ON paper_comments (parent_id)
  WHERE parent_id IS NOT NULL;

COMMIT;

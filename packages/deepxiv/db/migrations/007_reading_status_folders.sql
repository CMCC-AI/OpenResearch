BEGIN;

ALTER TABLE user_papers
  ADD COLUMN IF NOT EXISTS want_to_read BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS reading BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS completed BOOLEAN NOT NULL DEFAULT FALSE;

-- The existing bookmark action was labelled “想读”, so preserve that intent.
UPDATE user_papers
SET want_to_read = TRUE
WHERE bookmarked = TRUE
  AND want_to_read = FALSE;

CREATE INDEX IF NOT EXISTS user_papers_want_to_read_idx
  ON user_papers (user_id, last_read_at DESC)
  WHERE want_to_read;

CREATE INDEX IF NOT EXISTS user_papers_reading_idx
  ON user_papers (user_id, last_read_at DESC)
  WHERE reading;

CREATE INDEX IF NOT EXISTS user_papers_completed_idx
  ON user_papers (user_id, last_read_at DESC)
  WHERE completed;

COMMIT;

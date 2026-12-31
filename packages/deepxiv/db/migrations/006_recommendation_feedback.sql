BEGIN;

ALTER TABLE user_papers
  ADD COLUMN IF NOT EXISTS recommendation_feedback TEXT
    CHECK (recommendation_feedback IN ('not_interested', 'already_read'));

UPDATE user_papers
SET recommendation_feedback = 'not_interested'
WHERE dismissed = TRUE
  AND recommendation_feedback IS NULL;

CREATE INDEX IF NOT EXISTS user_papers_recommendation_feedback_idx
  ON user_papers (user_id, recommendation_feedback)
  WHERE recommendation_feedback IS NOT NULL;

COMMIT;

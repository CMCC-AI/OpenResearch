BEGIN;

ALTER TABLE papers
  ADD COLUMN IF NOT EXISTS github_stars INTEGER
    CHECK (github_stars >= 0),
  ADD COLUMN IF NOT EXISTS github_stars_fetched_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS papers_github_stars_refresh_idx
  ON papers (github_stars_fetched_at NULLS FIRST)
  WHERE github_url IS NOT NULL AND BTRIM(github_url) <> '';

COMMIT;

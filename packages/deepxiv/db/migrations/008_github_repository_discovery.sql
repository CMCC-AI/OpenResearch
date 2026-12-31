BEGIN;

ALTER TABLE papers
  ADD COLUMN IF NOT EXISTS github_url_source TEXT,
  ADD COLUMN IF NOT EXISTS github_url_confidence INTEGER
    CHECK (github_url_confidence BETWEEN 0 AND 100),
  ADD COLUMN IF NOT EXISTS github_url_discovered_at TIMESTAMPTZ;

UPDATE papers
SET
  github_url_source = COALESCE(github_url_source, 'source_metadata'),
  github_url_confidence = COALESCE(github_url_confidence, 100),
  github_url_discovered_at = COALESCE(github_url_discovered_at, updated_at)
WHERE github_url IS NOT NULL
  AND BTRIM(github_url) <> '';

CREATE INDEX IF NOT EXISTS papers_missing_github_url_idx
  ON papers (published_at DESC)
  WHERE github_url IS NULL OR BTRIM(github_url) = '';

COMMIT;

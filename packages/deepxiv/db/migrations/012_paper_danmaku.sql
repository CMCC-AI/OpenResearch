BEGIN;

CREATE TABLE IF NOT EXISTS paper_danmaku_artifacts (
  id BIGSERIAL PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  language TEXT NOT NULL DEFAULT 'zh-CN',
  input_hash TEXT NOT NULL,
  generator TEXT NOT NULL,
  prompt_version TEXT NOT NULL DEFAULT 'v1',
  source_kind TEXT NOT NULL,
  content JSONB NOT NULL,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (paper_id, language, input_hash)
);

CREATE UNIQUE INDEX IF NOT EXISTS paper_danmaku_artifacts_current_idx
  ON paper_danmaku_artifacts (paper_id, language)
  WHERE is_current;

CREATE INDEX IF NOT EXISTS paper_danmaku_artifacts_paper_idx
  ON paper_danmaku_artifacts (paper_id, created_at DESC);

COMMIT;

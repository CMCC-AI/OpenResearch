BEGIN;

CREATE TABLE IF NOT EXISTS paper_assets (
  id BIGSERIAL PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  asset_type TEXT NOT NULL,
  source_url TEXT NOT NULL,
  storage_provider TEXT NOT NULL DEFAULT 'local',
  storage_key TEXT NOT NULL,
  arxiv_version TEXT,
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  mime_type TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready'
    CHECK (status IN ('ready', 'failed')),
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (paper_id, asset_type, sha256)
);

CREATE UNIQUE INDEX IF NOT EXISTS paper_assets_current_idx
  ON paper_assets (paper_id, asset_type)
  WHERE is_current AND status = 'ready';

CREATE INDEX IF NOT EXISTS paper_assets_paper_idx
  ON paper_assets (paper_id, asset_type, created_at DESC);

COMMIT;

BEGIN;

CREATE TABLE IF NOT EXISTS papers (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  abstract TEXT NOT NULL DEFAULT '',
  authors JSONB NOT NULL DEFAULT '[]'::jsonb,
  categories TEXT[] NOT NULL DEFAULT ARRAY[]::text[],
  published_at TIMESTAMPTZ,
  source_revision TEXT,
  hf_url TEXT NOT NULL,
  arxiv_url TEXT NOT NULL,
  pdf_url TEXT NOT NULL,
  project_url TEXT,
  github_url TEXT,
  organization_name TEXT,
  organization_avatar_url TEXT,
  thumbnail_url TEXT,
  upvotes INTEGER NOT NULL DEFAULT 0 CHECK (upvotes >= 0),
  views_count INTEGER NOT NULL DEFAULT 0 CHECK (views_count >= 0),
  comments_count INTEGER NOT NULL DEFAULT 0 CHECK (comments_count >= 0),
  raw_source JSONB NOT NULL DEFAULT '{}'::jsonb,
  source_updated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS papers_published_at_idx
  ON papers (published_at DESC);
CREATE INDEX IF NOT EXISTS papers_popularity_idx
  ON papers (upvotes DESC, published_at DESC);

CREATE TABLE IF NOT EXISTS paper_source_occurrences (
  id BIGSERIAL PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  source TEXT NOT NULL,
  source_date DATE NOT NULL,
  source_position INTEGER,
  upvotes_snapshot INTEGER NOT NULL DEFAULT 0,
  comments_snapshot INTEGER NOT NULL DEFAULT 0,
  submitted_by TEXT,
  raw_source JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (paper_id, source, source_date)
);

CREATE INDEX IF NOT EXISTS paper_source_occurrences_date_idx
  ON paper_source_occurrences (source, source_date DESC);

CREATE TABLE IF NOT EXISTS paper_source_documents (
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  source_url TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (paper_id, kind)
);

CREATE TABLE IF NOT EXISTS processing_jobs (
  id BIGSERIAL PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  job_type TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'succeeded', 'dead')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  max_attempts INTEGER NOT NULL DEFAULT 5 CHECK (max_attempts > 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  locked_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (paper_id, job_type, input_hash)
);

CREATE INDEX IF NOT EXISTS processing_jobs_claim_idx
  ON processing_jobs (job_type, status, available_at, id);

CREATE TABLE IF NOT EXISTS paper_blog_artifacts (
  id BIGSERIAL PRIMARY KEY,
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  language TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  generator TEXT NOT NULL,
  content JSONB NOT NULL,
  is_current BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (paper_id, language, input_hash)
);

CREATE UNIQUE INDEX IF NOT EXISTS paper_blog_artifacts_current_idx
  ON paper_blog_artifacts (paper_id, language)
  WHERE is_current;

CREATE TABLE IF NOT EXISTS ingestion_runs (
  id BIGSERIAL PRIMARY KEY,
  source TEXT NOT NULL,
  requested_from DATE NOT NULL,
  requested_to DATE NOT NULL,
  status TEXT NOT NULL
    CHECK (status IN ('running', 'succeeded', 'failed')),
  fetched_count INTEGER NOT NULL DEFAULT 0,
  upserted_count INTEGER NOT NULL DEFAULT 0,
  enqueued_count INTEGER NOT NULL DEFAULT 0,
  error_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

COMMIT;

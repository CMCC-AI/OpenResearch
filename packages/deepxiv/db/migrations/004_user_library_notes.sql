BEGIN;

CREATE TABLE IF NOT EXISTS user_papers (
  user_id TEXT NOT NULL,
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  bookmarked BOOLEAN NOT NULL DEFAULT FALSE,
  liked BOOLEAN NOT NULL DEFAULT FALSE,
  last_page INTEGER NOT NULL DEFAULT 1 CHECK (last_page > 0),
  first_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, paper_id)
);

CREATE INDEX IF NOT EXISTS user_papers_recent_idx
  ON user_papers (user_id, last_read_at DESC);

CREATE INDEX IF NOT EXISTS user_papers_protected_idx
  ON user_papers (paper_id)
  WHERE bookmarked OR liked;

CREATE TABLE IF NOT EXISTS paper_notes (
  id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  paper_id TEXT NOT NULL REFERENCES papers(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'highlight'
    CHECK (kind IN ('highlight', 'standalone')),
  page_number INTEGER NOT NULL DEFAULT 0 CHECK (page_number >= 0),
  selected_text TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  color TEXT NOT NULL DEFAULT '#fef08a',
  norm_rects JSONB NOT NULL DEFAULT '[]'::jsonb,
  pdf_sha256 TEXT,
  paper_version TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS paper_notes_user_paper_idx
  ON paper_notes (user_id, paper_id, created_at DESC);

CREATE INDEX IF NOT EXISTS paper_notes_paper_idx
  ON paper_notes (paper_id);

COMMIT;

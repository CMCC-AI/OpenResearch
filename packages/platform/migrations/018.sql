-- Multi-source paper tracking metadata (arXiv + HuggingFace Daily Papers + OpenAlex)

ALTER TABLE arxiv_papers
  ADD COLUMN IF NOT EXISTS source varchar(32) NOT NULL DEFAULT 'arxiv',
  ADD COLUMN IF NOT EXISTS external_url text,
  ADD COLUMN IF NOT EXISTS community_upvotes int NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_arxiv_papers_source
  ON arxiv_papers (source, published_date DESC);

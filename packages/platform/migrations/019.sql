-- Living Topic Article + Chronological Progress Chronicle

CREATE TABLE IF NOT EXISTS track_topic_articles (
  subscription_id         uuid PRIMARY KEY REFERENCES track_subscriptions(id) ON DELETE CASCADE,
  user_id                 uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  version                 int NOT NULL DEFAULT 1,
  title                   text NOT NULL,
  subtitle                text NOT NULL DEFAULT '',
  executive_overview      text NOT NULL DEFAULT '',
  key_threads             jsonb NOT NULL DEFAULT '[]'::jsonb,
  open_questions          jsonb NOT NULL DEFAULT '[]'::jsonb,
  citation_index          jsonb NOT NULL DEFAULT '{}'::jsonb,
  total_papers_integrated int NOT NULL DEFAULT 0,
  total_updates           int NOT NULL DEFAULT 0,
  last_batch_date         date,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS track_article_entries (
  id              uuid PRIMARY KEY,
  subscription_id uuid NOT NULL REFERENCES track_subscriptions(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  entry_number    int NOT NULL,
  batch_date      date NOT NULL,
  headline        text NOT NULL,
  delta_summary   text NOT NULL DEFAULT '',
  sections        jsonb NOT NULL DEFAULT '[]'::jsonb,
  paper_ids       text[] NOT NULL DEFAULT '{}',
  article_version int NOT NULL DEFAULT 1,
  synthesis_mode  varchar(32) NOT NULL DEFAULT 'llm',
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, batch_date)
);
CREATE INDEX IF NOT EXISTS idx_track_article_entries_sub_date
  ON track_article_entries (subscription_id, batch_date DESC, entry_number DESC);

-- Immutable Article Version History Snapshots

CREATE TABLE IF NOT EXISTS track_topic_article_versions (
  id                      uuid PRIMARY KEY,
  subscription_id         uuid NOT NULL REFERENCES track_subscriptions(id) ON DELETE CASCADE,
  user_id                 uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  version                 int NOT NULL,
  batch_date              date,
  title                   text NOT NULL,
  subtitle                text NOT NULL DEFAULT '',
  executive_overview      text NOT NULL DEFAULT '',
  key_threads             jsonb NOT NULL DEFAULT '[]'::jsonb,
  open_questions          jsonb NOT NULL DEFAULT '[]'::jsonb,
  citation_index          jsonb NOT NULL DEFAULT '{}'::jsonb,
  total_papers_integrated int NOT NULL DEFAULT 0,
  total_updates           int NOT NULL DEFAULT 0,
  entry_snapshot          jsonb NOT NULL DEFAULT '{}'::jsonb,
  synthesis_mode          varchar(32) NOT NULL DEFAULT 'llm',
  created_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, version)
);
CREATE INDEX IF NOT EXISTS idx_track_article_versions_sub_ver
  ON track_topic_article_versions (subscription_id, version DESC);

INSERT INTO track_topic_article_versions (
  id, subscription_id, user_id, version, batch_date,
  title, subtitle, executive_overview, key_threads, open_questions,
  citation_index, total_papers_integrated, total_updates,
  entry_snapshot, synthesis_mode, created_at
)
SELECT
  gen_random_uuid(),
  a.subscription_id,
  a.user_id,
  a.version,
  a.last_batch_date,
  a.title,
  a.subtitle,
  a.executive_overview,
  a.key_threads,
  a.open_questions,
  a.citation_index,
  a.total_papers_integrated,
  a.total_updates,
  COALESCE(
    (
      SELECT jsonb_build_object(
        'id', e.id,
        'entryNumber', e.entry_number,
        'batchDate', e.batch_date::text,
        'headline', e.headline,
        'deltaSummary', e.delta_summary,
        'sections', e.sections,
        'paperIds', e.paper_ids,
        'articleVersion', e.article_version,
        'synthesisMode', e.synthesis_mode,
        'createdAt', e.created_at
      )
      FROM track_article_entries e
      WHERE e.subscription_id = a.subscription_id
      ORDER BY (e.article_version = a.version) DESC, e.batch_date DESC, e.entry_number DESC
      LIMIT 1
    ),
    '{}'::jsonb
  ),
  COALESCE(
    (
      SELECT e.synthesis_mode
      FROM track_article_entries e
      WHERE e.subscription_id = a.subscription_id
      ORDER BY (e.article_version = a.version) DESC, e.batch_date DESC, e.entry_number DESC
      LIMIT 1
    ),
    'llm'
  ),
  a.updated_at
FROM track_topic_articles a
ON CONFLICT (subscription_id, version) DO NOTHING;

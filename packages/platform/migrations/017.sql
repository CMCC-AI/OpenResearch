-- Paper Tracking (MVP + V2 schema reservation)
-- Vectors use native PostgreSQL real[] for zero-image-change compatibility with postgres:17-alpine
-- and arbitrary embedding dimensions (1024/1536/3072).

CREATE TABLE IF NOT EXISTS arxiv_papers (
  arxiv_base_id  varchar(32) PRIMARY KEY,
  latest_version varchar(8) NOT NULL DEFAULT 'v1',
  title          text NOT NULL,
  abstract       text NOT NULL,
  authors        jsonb NOT NULL DEFAULT '[]'::jsonb,
  authors_text   text NOT NULL DEFAULT '',
  affiliations   jsonb NOT NULL DEFAULT '[]'::jsonb,
  categories     text[] NOT NULL DEFAULT '{}',
  published_date date NOT NULL,
  pdf_url        text NOT NULL,
  code_urls      jsonb NOT NULL DEFAULT '[]'::jsonb,
  has_code       boolean NOT NULL DEFAULT false,
  paper_type     varchar(32),
  embedding      real[],
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_arxiv_pub_date
  ON arxiv_papers (published_date DESC);
CREATE INDEX IF NOT EXISTS idx_arxiv_categories
  ON arxiv_papers USING GIN (categories);

CREATE TABLE IF NOT EXISTS arxiv_sync_batches (
  batch_date     date PRIMARY KEY,
  total_fetched  int NOT NULL DEFAULT 0,
  new_papers     int NOT NULL DEFAULT 0,
  embedded_count int NOT NULL DEFAULT 0,
  sync_status    varchar(20) NOT NULL DEFAULT 'completed' CHECK (sync_status IN ('running', 'completed', 'failed')),
  error_message  text,
  last_synced_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS track_subscriptions (
  id                         uuid PRIMARY KEY,
  user_id                    uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  name                       varchar(100) NOT NULL,
  track_status               varchar(20) NOT NULL DEFAULT 'active' CHECK (track_status IN ('draft', 'active', 'paused', 'archived')),
  intent_description         text NOT NULL,
  structured_profile         jsonb NOT NULL DEFAULT '{"core_topics":[],"method_preferences":[],"strict_boundaries":[]}'::jsonb,
  negative_filters           text[] NOT NULL DEFAULT '{}',
  tracked_entities           jsonb NOT NULL DEFAULT '{"authors":[],"orgs":[],"repos":[]}'::jsonb,
  seed_paper_ids             text[] NOT NULL DEFAULT '{}',
  arxiv_categories           text[] NOT NULL DEFAULT '{}',
  daily_quota                int NOT NULL DEFAULT 8 CHECK (daily_quota BETWEEN 1 AND 20),
  quality_threshold          double precision NOT NULL DEFAULT 7.0 CHECK (quality_threshold >= 0 AND quality_threshold <= 10),
  strict_mode                boolean NOT NULL DEFAULT true,
  explicit_positive_centroid real[],
  explicit_negative_centroid real[],
  created_at                 timestamptz NOT NULL DEFAULT now(),
  updated_at                 timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_track_subs_user
  ON track_subscriptions (user_id, track_status, updated_at DESC);

CREATE TABLE IF NOT EXISTS track_daily_runs (
  id                   uuid PRIMARY KEY,
  subscription_id      uuid NOT NULL REFERENCES track_subscriptions(id) ON DELETE CASCADE,
  user_id              uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  batch_date           date NOT NULL,
  scanned_count        int NOT NULL DEFAULT 0,
  l1_candidate_count   int NOT NULL DEFAULT 0,
  l2_passed_count      int NOT NULL DEFAULT 0,
  selected_count       int NOT NULL DEFAULT 0,
  daily_brief_headline text NOT NULL DEFAULT '',
  discarded_notes      jsonb NOT NULL DEFAULT '[]'::jsonb,
  near_miss_papers     jsonb NOT NULL DEFAULT '[]'::jsonb,
  funnel_meta          jsonb NOT NULL DEFAULT '{}'::jsonb,
  duration_ms          int NOT NULL DEFAULT 0,
  run_status           varchar(20) NOT NULL DEFAULT 'completed' CHECK (run_status IN ('running', 'completed', 'failed')),
  error_message        text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, batch_date)
);
CREATE INDEX IF NOT EXISTS idx_track_runs_sub_date
  ON track_daily_runs (subscription_id, batch_date DESC);

CREATE TABLE IF NOT EXISTS track_daily_deliveries (
  id                     uuid PRIMARY KEY,
  subscription_id        uuid NOT NULL REFERENCES track_subscriptions(id) ON DELETE CASCADE,
  user_id                uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  batch_date             date NOT NULL,
  arxiv_base_id          varchar(32) NOT NULL REFERENCES arxiv_papers(arxiv_base_id) ON DELETE CASCADE,
  rank_position          int NOT NULL,
  match_type             varchar(20) NOT NULL CHECK (match_type IN ('core_match', 'entity_hit')),
  l2_scores              jsonb NOT NULL,
  l3_quality_score       double precision NOT NULL,
  personalized_rationale text NOT NULL,
  tldr                   text NOT NULL,
  tags                   text[] NOT NULL DEFAULT '{}',
  deep_read_hooks        jsonb NOT NULL DEFAULT '[]'::jsonb,
  delivery_item_status   varchar(20) NOT NULL DEFAULT 'unread' CHECK (delivery_item_status IN ('unread', 'viewed', 'deep_reading', 'bookmarked', 'dismissed')),
  created_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subscription_id, arxiv_base_id)
);
CREATE INDEX IF NOT EXISTS idx_track_deliveries_sub_date
  ON track_daily_deliveries (subscription_id, batch_date DESC, rank_position ASC);

CREATE TABLE IF NOT EXISTS track_feedback_events (
  id              uuid PRIMARY KEY,
  subscription_id uuid REFERENCES track_subscriptions(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  arxiv_base_id   varchar(32) NOT NULL,
  signal_scope    varchar(20) NOT NULL CHECK (signal_scope IN ('ranking_active', 'proposal_only')),
  event_type      varchar(32) NOT NULL,
  reason_tag      varchar(32),
  extracted_notes text,
  base_weight     double precision NOT NULL,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_feedback_sub_scope
  ON track_feedback_events (subscription_id, signal_scope, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_feedback_user_scope
  ON track_feedback_events (user_id, signal_scope, created_at DESC);

CREATE TABLE IF NOT EXISTS track_profile_proposals (
  id                 uuid PRIMARY KEY,
  subscription_id    uuid REFERENCES track_subscriptions(id) ON DELETE CASCADE,
  user_id            uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  proposal_type      varchar(32) NOT NULL CHECK (proposal_type IN ('add_focus', 'weaken_focus', 'add_exclude', 'create_new_tracker')),
  summary_text       text NOT NULL,
  evidence_paper_ids text[] NOT NULL DEFAULT '{}',
  suggested_patch    jsonb NOT NULL DEFAULT '{}'::jsonb,
  proposal_status    varchar(20) NOT NULL DEFAULT 'pending' CHECK (proposal_status IN ('pending', 'accepted', 'split_created', 'edited_accepted', 'rejected')),
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_track_proposals_user_status
  ON track_profile_proposals (user_id, proposal_status, created_at DESC);

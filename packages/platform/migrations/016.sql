CREATE TABLE IF NOT EXISTS user_history_index (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  source_kind text NOT NULL CHECK (source_kind IN ('cloud', 'local')),
  node_id uuid REFERENCES local_nodes(id) ON DELETE SET NULL,
  workspace_id uuid REFERENCES workspaces(id) ON DELETE SET NULL,
  external_ref text NOT NULL,
  title text NOT NULL,
  domain text NOT NULL DEFAULT 'general',
  status text NOT NULL DEFAULT 'completed',
  summary_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  report_markdown text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, source_kind, external_ref)
);
CREATE INDEX IF NOT EXISTS user_history_index_user_updated
  ON user_history_index(user_id, updated_at DESC);

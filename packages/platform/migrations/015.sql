ALTER TABLE local_client_tokens
  ADD COLUMN IF NOT EXISTS refresh_token_hash text UNIQUE,
  ADD COLUMN IF NOT EXISTS refresh_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS os text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS arch text NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS app_version text NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS local_nodes (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  token_id uuid UNIQUE NOT NULL REFERENCES local_client_tokens(id) ON DELETE CASCADE,
  device_name text NOT NULL DEFAULT '',
  os text NOT NULL DEFAULT '',
  arch text NOT NULL DEFAULT '',
  app_version text NOT NULL DEFAULT '',
  capabilities_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  projects_summary_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  active_jobs_json jsonb NOT NULL DEFAULT '[]'::jsonb,
  last_heartbeat_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS local_nodes_user_heartbeat
  ON local_nodes(user_id, last_heartbeat_at DESC);

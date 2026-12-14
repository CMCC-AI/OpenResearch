CREATE TABLE IF NOT EXISTS local_client_tokens (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  token_hash text UNIQUE NOT NULL,
  device_name text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS local_client_tokens_user ON local_client_tokens(user_id);

CREATE TABLE IF NOT EXISTS local_client_auth_codes (
  token_hash text PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES platform_users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  code_challenge text NOT NULL,
  redirect_uri text NOT NULL,
  state text NOT NULL,
  device_name text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS local_client_auth_codes_expiry ON local_client_auth_codes(expires_at);

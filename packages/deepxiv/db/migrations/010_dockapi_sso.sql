BEGIN;

-- External identities do not have a local email/password credential.
ALTER TABLE users ALTER COLUMN email DROP NOT NULL;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;

CREATE TABLE IF NOT EXISTS user_identities (
  provider TEXT NOT NULL CHECK (provider = 'dockapi'),
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (provider, subject),
  UNIQUE (provider, user_id)
);

ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS sso_session_id TEXT;
ALTER TABLE user_sessions ADD COLUMN IF NOT EXISTS sso_subject TEXT;

COMMIT;

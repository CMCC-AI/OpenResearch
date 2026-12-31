BEGIN;

ALTER TABLE user_identities
  DROP CONSTRAINT IF EXISTS user_identities_provider_check;

ALTER TABLE user_sessions
  ADD COLUMN IF NOT EXISTS sso_provider TEXT;

-- Old DockAPI identities and sessions are retained as historical data, but the
-- application accepts only provider='openresearch' after this migration.
CREATE INDEX IF NOT EXISTS user_identities_openresearch_subject
  ON user_identities(subject) WHERE provider = 'openresearch';

COMMIT;

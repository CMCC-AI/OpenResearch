-- Multi-locale support for user preferences, featured cases, and paper tracking.
-- Existing users, featured cases, and tracking subscriptions in production are Chinese,
-- so their defaults preserve historical rows; new rows pass the user's locale.

ALTER TABLE platform_users
  ADD COLUMN IF NOT EXISTS locale text NOT NULL DEFAULT 'zh-CN';

ALTER TABLE featured_cases
  ADD COLUMN IF NOT EXISTS locale text NOT NULL DEFAULT 'zh-CN',
  ADD COLUMN IF NOT EXISTS translations jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE track_subscriptions
  ADD COLUMN IF NOT EXISTS language varchar(16) NOT NULL DEFAULT 'zh-CN';

-- Recognize overlapping retries without storing the caller's replay cursor.
ALTER TABLE mcp_subscriptions
  ADD COLUMN renewal_hash text,
  ADD COLUMN renewal_truncated boolean NOT NULL DEFAULT false;

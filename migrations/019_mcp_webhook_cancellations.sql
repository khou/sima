-- Only explicit unsubscribe changes this marker. Automatic removal leaves it alone.
CREATE TABLE mcp_webhook_cancellations (
  id text PRIMARY KEY,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  cancelled_at timestamptz NOT NULL DEFAULT clock_timestamp()
);

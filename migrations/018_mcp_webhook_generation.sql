-- The public subscription ID repeats after unsubscribe and resubscribe.
ALTER TABLE mcp_subscriptions ADD COLUMN generation uuid NOT NULL DEFAULT gen_random_uuid();

-- Once set, only this termination notice can be delivered until the row is removed.
ALTER TABLE mcp_subscriptions ADD COLUMN termination_id text;

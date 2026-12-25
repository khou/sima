-- Only the app that last refreshed a live subscription can ignore an older cursor.
ALTER TABLE mcp_subscriptions ADD COLUMN live_server uuid;

CREATE TABLE push_webhooks (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  url text,
  push_owners text[] NOT NULL DEFAULT '{}',
  secret bytea,
  pending_url text,
  pending_owners text[],
  code_hash text UNIQUE,
  expires_at timestamptz
);

-- Remember the card revision claimed, so a new update re-arms the reminder.
ALTER TABLE cards ADD COLUMN last_stale_push_for timestamptz;

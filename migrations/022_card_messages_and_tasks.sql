ALTER TABLE cards
  ADD COLUMN assigned_at timestamptz,
  ADD COLUMN assigned_seen_at timestamptz;

CREATE TABLE owner_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL,
  card_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('follow_up', 'task', 'approval_decision')),
  body text NOT NULL,
  source text NOT NULL DEFAULT 'typed' CHECK (source IN ('typed', 'voice')),
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz,
  sent_call uuid,
  FOREIGN KEY (workspace_id, card_id) REFERENCES cards(workspace_id, id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, bot_id) REFERENCES bots(workspace_id, id)
);
CREATE INDEX owner_messages_unread ON owner_messages(workspace_id, bot_id)
  WHERE delivered_at IS NULL;

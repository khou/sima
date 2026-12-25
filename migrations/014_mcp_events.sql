-- A per-bot counter serializes inserts until commit. A sequence alone could
-- let a reader advance past an earlier insert that has not yet committed.
CREATE TABLE mcp_event_heads (
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  position bigint NOT NULL,
  discarded bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, bot_id)
);

CREATE TABLE mcp_events (
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  position bigint NOT NULL,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(),
  name text NOT NULL,
  card_id uuid NOT NULL,
  kind text NOT NULL,
  title text NOT NULL,
  owner text NOT NULL,
  unnamed boolean NOT NULL,
  status text NOT NULL,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (workspace_id, bot_id, position),
  FOREIGN KEY (workspace_id, bot_id) REFERENCES mcp_event_heads
);
CREATE INDEX mcp_events_expiry ON mcp_events(occurred_at);
CREATE INDEX mcp_events_replay ON mcp_events(workspace_id, bot_id, name, position);
CREATE INDEX mcp_status_requests ON mcp_events(card_id, occurred_at) WHERE name='card.status_requested';

ALTER TABLE cards ADD COLUMN last_stale_event_for timestamptz;
CREATE INDEX cards_stale_events ON cards(updated_at)
  WHERE status='progress' AND last_stale_event_for IS DISTINCT FROM updated_at;

CREATE FUNCTION record_mcp_event(c cards, event_name text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  pos bigint;
  bot text;
BEGIN
  SELECT name INTO bot FROM bots WHERE workspace_id=c.workspace_id AND id=c.bot_id AND NOT removed;
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO mcp_event_heads(workspace_id,bot_id,position) VALUES(c.workspace_id,c.bot_id,1)
    ON CONFLICT(workspace_id,bot_id) DO UPDATE SET position=mcp_event_heads.position+1
    RETURNING position INTO pos;
  INSERT INTO mcp_events(workspace_id,bot_id,position,name,card_id,kind,title,owner,unnamed,status)
    VALUES(c.workspace_id,c.bot_id,pos,event_name,c.id,c.kind,c.subject,COALESCE(c.bot_name,bot),c.bot_name IS NULL,c.status);
  PERFORM pg_notify('sima_board',c.workspace_id::text);
END;
$$;

CREATE TABLE mcp_subscriptions (
  id text PRIMARY KEY,
  workspace_id uuid NOT NULL,
  bot_id uuid NOT NULL,
  grant_id uuid NOT NULL,
  resource text NOT NULL,
  name text NOT NULL,
  arguments jsonb NOT NULL,
  url bytea NOT NULL,
  secret bytea NOT NULL,
  previous_secret bytea,
  rotate_until timestamptz,
  sep boolean NOT NULL,
  expires_at timestamptz NOT NULL,
  position bigint NOT NULL,
  pending_message text,
  attempts int NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  lease uuid,
  FOREIGN KEY (workspace_id, bot_id) REFERENCES bots(workspace_id, id)
);
CREATE INDEX mcp_subscriptions_bot ON mcp_subscriptions(workspace_id, bot_id);
CREATE INDEX mcp_subscriptions_due ON mcp_subscriptions(next_attempt_at);

-- Record the previous owner and status while the writer holds the card lock.
-- The scanner, Grok relay and status requests already claim this same marker.
CREATE FUNCTION record_stale_before_update() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM record_mcp_event(OLD, 'card.stale');
  NEW.last_stale_event_for := OLD.updated_at;
  RETURN NEW;
END;
$$;

CREATE TRIGGER record_stale_before_update
BEFORE UPDATE OF updated_at, status, bot_name, context_requested_at ON cards
FOR EACH ROW WHEN (
  OLD.kind = 'thread' AND OLD.status = 'progress'
  AND OLD.last_stale_event_for IS DISTINCT FROM OLD.updated_at
  AND OLD.updated_at <= clock_timestamp() - interval '30 minutes'
)
EXECUTE FUNCTION record_stale_before_update();

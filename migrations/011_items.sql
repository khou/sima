ALTER TABLE cards
    DROP CONSTRAINT cards_kind_check,
    ADD CONSTRAINT cards_kind_check CHECK (kind IN ('thread', 'todo', 'item')),
    ADD COLUMN artifact text,
    ADD COLUMN artifact_type text,
    ADD COLUMN expires_at timestamptz,
    ADD COLUMN dedupe_key text,
    ADD COLUMN acked_at timestamptz;

CREATE UNIQUE INDEX cards_item_dedupe_key_idx
    ON cards (workspace_id, bot_id, bot_name, dedupe_key)
    WHERE kind = 'item'
      AND status = 'input'
      AND dedupe_key IS NOT NULL;

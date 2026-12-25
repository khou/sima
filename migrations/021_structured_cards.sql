ALTER TABLE cards
  ADD COLUMN goal text,
  ADD COLUMN summary text,
  ADD COLUMN next_step text,
  ADD COLUMN deliverable text,
  ADD COLUMN deliverable_at timestamptz;

CREATE TABLE card_history (
  id bigserial PRIMARY KEY,
  workspace_id uuid NOT NULL,
  card_id uuid NOT NULL,
  author text NOT NULL,
  line text,
  goal text,
  summary text,
  next_step text,
  status text NOT NULL,
  stage text,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (workspace_id, card_id) REFERENCES cards(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX card_history_card ON card_history(workspace_id, card_id, created_at DESC);

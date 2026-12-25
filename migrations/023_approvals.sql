ALTER TABLE cards
  ADD COLUMN decision_kind text CHECK (decision_kind IN ('approval')),
  ADD COLUMN action text,
  ADD COLUMN proposal_revision int NOT NULL DEFAULT 0,
  ADD COLUMN revision_of uuid,
  ADD FOREIGN KEY (workspace_id, revision_of) REFERENCES cards(workspace_id, id) ON DELETE SET NULL (revision_of);

CREATE INDEX cards_revision_of ON cards(workspace_id, revision_of) WHERE revision_of IS NOT NULL;

ALTER TABLE questions
  ADD COLUMN decision text CHECK (decision IN ('approve', 'approve_edited', 'reject')),
  ADD COLUMN edited_text text;

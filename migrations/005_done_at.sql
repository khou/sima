ALTER TABLE cards ADD COLUMN done_at timestamptz;
UPDATE cards SET done_at=updated_at WHERE status='done' AND kind='thread';
CREATE INDEX IF NOT EXISTS questions_workspace_card ON questions(workspace_id, card_id);

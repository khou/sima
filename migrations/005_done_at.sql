ALTER TABLE cards ADD COLUMN done_at timestamptz;
UPDATE cards SET done_at=updated_at WHERE status='done';

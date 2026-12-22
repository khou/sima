ALTER TABLE cards ADD COLUMN stages text[],
 ADD COLUMN stage_index int,
 ADD COLUMN stage_updated_at timestamptz,
 ADD COLUMN status_requested_at timestamptz,
 ADD COLUMN status_request_pending_at timestamptz;

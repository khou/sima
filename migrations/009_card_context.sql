ALTER TABLE cards ADD COLUMN context_requested_at timestamptz,
 ADD COLUMN context_text text,
 ADD COLUMN context_added_at timestamptz;

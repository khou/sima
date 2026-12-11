CREATE TABLE workspace_settings (
  workspace_id uuid PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  mode text CHECK (mode IN ('light', 'dark', 'glass', 'system')),
  accent text CHECK (accent ~ '^#[0-9a-f]{6}$'),
  font text CHECK (font IN ('inter', 'system', 'serif', 'mono')),
  font_size text CHECK (font_size IN ('small', 'default', 'large')),
  updated_by_name text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

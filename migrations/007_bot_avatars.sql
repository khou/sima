CREATE TABLE bot_avatars (
  workspace_id uuid NOT NULL REFERENCES workspaces(id),
  bot_name text NOT NULL,
  png bytea NOT NULL,
  sha256 text NOT NULL,
  color text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, bot_name)
);
CREATE INDEX bot_avatars_hash ON bot_avatars(workspace_id, sha256);

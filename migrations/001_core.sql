CREATE TABLE users (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), github_id text UNIQUE NOT NULL, login text NOT NULL
);
CREATE TABLE workspaces (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id uuid UNIQUE NOT NULL REFERENCES users(id)
);
CREATE TABLE web_sessions (
 token_hash text PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), csrf text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE login_states (
 state_hash text PRIMARY KEY, return_path text NOT NULL, expires_at timestamptz NOT NULL
);
CREATE TABLE oauth_clients (client_id text PRIMARY KEY, metadata jsonb NOT NULL);
CREATE TABLE bots (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL REFERENCES workspaces(id),
 client_id text NOT NULL, name text NOT NULL, removed boolean NOT NULL DEFAULT false,
 UNIQUE(workspace_id,client_id), UNIQUE(workspace_id,id)
);
CREATE TABLE oauth_codes (
 hash text PRIMARY KEY, workspace_id uuid NOT NULL, bot_id uuid NOT NULL,
 challenge text NOT NULL, redirect_uri text NOT NULL, resource text, expires_at timestamptz NOT NULL,
 FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)
);
CREATE TABLE oauth_tokens (
 hash text PRIMARY KEY, workspace_id uuid NOT NULL, bot_id uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('access','refresh')), resource text, expires_at timestamptz NOT NULL,
 FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)
);
CREATE TABLE cards (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL REFERENCES workspaces(id),
 kind text NOT NULL CHECK(kind IN ('thread','todo')), subject text NOT NULL,
 status text NOT NULL CHECK(status IN ('todo','progress','input','review','done')),
 bot_id uuid, creator_kind text NOT NULL CHECK(creator_kind IN ('human','bot')), creator_name text NOT NULL,
 live_line text, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(workspace_id,id), FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)
);
CREATE TABLE questions (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), workspace_id uuid NOT NULL, card_id uuid NOT NULL, bot_id uuid NOT NULL,
 question text NOT NULL, options jsonb NOT NULL, context text NOT NULL, asked_at timestamptz NOT NULL DEFAULT now(),
 answer text, answered_at timestamptz, delivered_at timestamptz,
 FOREIGN KEY(workspace_id,card_id) REFERENCES cards(workspace_id,id),
 FOREIGN KEY(workspace_id,bot_id) REFERENCES bots(workspace_id,id)
);
CREATE UNIQUE INDEX one_open_question ON questions(workspace_id,card_id) WHERE answered_at IS NULL;
CREATE TABLE consents (
 hash text PRIMARY KEY, workspace_id uuid NOT NULL REFERENCES workspaces(id), client_id text NOT NULL,
 params jsonb NOT NULL, expires_at timestamptz NOT NULL
);

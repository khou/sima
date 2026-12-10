-- Existing tokens have no recoverable grant relationship; require reconnect.
DELETE FROM oauth_tokens;
ALTER TABLE oauth_tokens ADD COLUMN grant_id uuid NOT NULL,
 ADD COLUMN grant_expires_at timestamptz NOT NULL, ADD COLUMN used boolean NOT NULL DEFAULT false;
ALTER TABLE cards ADD COLUMN live_line_at timestamptz;
ALTER TABLE oauth_clients ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
UPDATE oauth_clients SET metadata=jsonb_set(metadata,'{client_secret}',to_jsonb(encode(sha256(convert_to(metadata->>'client_secret','UTF8')),'hex'))) WHERE metadata->>'client_secret' IS NOT NULL;
CREATE INDEX questions_unread ON questions(workspace_id,bot_id) WHERE answered_at IS NOT NULL AND delivered_at IS NULL;
CREATE INDEX cards_status ON cards(workspace_id,status);
CREATE INDEX tokens_bot ON oauth_tokens(bot_id);
CREATE INDEX tokens_expiry ON oauth_tokens(expires_at);
CREATE INDEX tokens_grant ON oauth_tokens(grant_id);
CREATE INDEX sessions_expiry ON web_sessions(expires_at);
CREATE INDEX codes_expiry ON oauth_codes(expires_at);
UPDATE oauth_clients SET metadata = (
 SELECT jsonb_object_agg(key,value) FROM jsonb_each(metadata)
 WHERE key IN ('client_id','client_id_issued_at','client_name','redirect_uris','token_endpoint_auth_method','grant_types','response_types','client_secret','client_secret_expires_at')
);
UPDATE cards SET status='input' WHERE EXISTS (
 SELECT 1 FROM questions q WHERE q.workspace_id=cards.workspace_id AND q.card_id=cards.id AND q.answered_at IS NULL
);
DELETE FROM questions q USING bots b WHERE q.workspace_id=b.workspace_id AND q.bot_id=b.id AND b.removed AND q.answered_at IS NULL;
UPDATE cards c SET status='todo' FROM bots b WHERE c.workspace_id=b.workspace_id AND c.bot_id=b.id AND b.removed AND c.status='input';

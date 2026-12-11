-- NOTE: renumber at merge; other branches also add 007
CREATE TABLE client_assertions (
  client_id text NOT NULL,
  jti_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (client_id, jti_hash)
);
CREATE INDEX client_assertions_expiry ON client_assertions (expires_at);

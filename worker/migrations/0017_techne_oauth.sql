-- Sign in with Techne (ATProto OAuth 2.1, PAR + PKCE + DPoP).
-- Pending OAuth authorization states, server-held OAuth sessions, and browser web sessions.
-- Never expose tokens or DPoP private keys to the browser or logs.

CREATE TABLE IF NOT EXISTS techne_oauth_states (
  state               TEXT PRIMARY KEY,
  nonce               TEXT NOT NULL,
  code_verifier       TEXT NOT NULL,
  dpop_jwk            TEXT NOT NULL,
  dpop_nonce          TEXT,
  issuer              TEXT NOT NULL,
  pds_url             TEXT NOT NULL,
  token_endpoint      TEXT NOT NULL,
  revocation_endpoint TEXT,
  return_to           TEXT NOT NULL,
  hops                INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL,
  expires_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_techne_oauth_states_expires ON techne_oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS techne_oauth_sessions (
  did                 TEXT PRIMARY KEY,
  pds_url             TEXT NOT NULL,
  issuer              TEXT NOT NULL,
  token_endpoint      TEXT NOT NULL,
  revocation_endpoint TEXT,
  access_token        TEXT NOT NULL,
  refresh_token       TEXT,
  expires_at          TEXT,
  dpop_jwk            TEXT NOT NULL,
  dpop_nonce          TEXT,
  scope               TEXT,
  handle              TEXT,
  email               TEXT,
  email_confirmed     INTEGER NOT NULL DEFAULT 0,
  home_account        INTEGER NOT NULL DEFAULT 0,
  -- One isolate at a time spends the refresh token: the claim holder writes its expiry here.
  refresh_lock_until  TEXT,
  updated_at          TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS techne_web_sessions (
  id_hash    TEXT PRIMARY KEY,
  did        TEXT NOT NULL,
  handle     TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_techne_web_sessions_did ON techne_web_sessions(did);
CREATE INDEX IF NOT EXISTS idx_techne_web_sessions_expires ON techne_web_sessions(expires_at);

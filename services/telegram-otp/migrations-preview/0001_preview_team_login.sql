-- Separate preview team-login database (mesup-preview-team-login).
-- NOT the main Telegram-linking D1; applying this never touches main.
-- Passwords and setup tokens are stored only as hashes. Revocation is
-- revoked_at_ms = now, effective on the next attempt. Audit rows carry
-- no password, token, code, phone number, or raw IP.

CREATE TABLE IF NOT EXISTS internal_team_credentials (
  username TEXT PRIMARY KEY,
  internal_email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  revoked_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS internal_team_login_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL,
  requester_hash TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('success', 'failure', 'rate_limited', 'revoked')),
  at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS internal_team_login_audit_lookup
  ON internal_team_login_audit (username, requester_hash, at_ms);

CREATE TABLE IF NOT EXISTS internal_team_setup_tokens (
  token_hash TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  used_at_ms INTEGER,
  created_at_ms INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS internal_team_setup_tokens_username
  ON internal_team_setup_tokens (username, used_at_ms);

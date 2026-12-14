-- MesUp Telegram linking registry (Cloudflare D1).
--
-- This database holds ONLY the private phone <-> Telegram link registry and
-- short-lived link attempts. Supabase remains the owner of Phone OTP codes,
-- sessions, application data, and RLS. No OTP code is ever stored here, and
-- link tokens are stored only as SHA-256 hashes. All timestamps are Unix
-- epoch milliseconds (UTC). Phone numbers are validated as E.164 by the
-- Worker before they reach this schema; the CHECKs below are a backstop.

CREATE TABLE telegram_link_attempts (
  -- SHA-256 hex of the high-entropy /start token. The token itself is never
  -- stored, so a database leak does not hand out usable link links.
  token_hash TEXT PRIMARY KEY CHECK (length(token_hash) = 64),
  phone_e164 TEXT NOT NULL CHECK (
    substr(phone_e164, 1, 1) = '+'
    AND length(phone_e164) BETWEEN 8 AND 16
    AND phone_e164 NOT GLOB '*[^0-9+]*'
  ),
  -- HMAC-SHA256 hex of the requesting IP, used only for rate limiting.
  -- The raw IP address is never stored.
  requester_hash TEXT NOT NULL CHECK (length(requester_hash) = 64),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'consumed', 'rejected')),
  -- Set atomically when the /start token is claimed in a private chat.
  -- Expiry is enforced by comparing expires_at, not by a status flip.
  telegram_user_id INTEGER,
  telegram_chat_id INTEGER,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  started_at INTEGER,
  consumed_at INTEGER,
  CHECK (expires_at > created_at),
  CHECK ((telegram_user_id IS NULL) = (telegram_chat_id IS NULL))
);

CREATE INDEX telegram_link_attempts_phone_created
  ON telegram_link_attempts (phone_e164, created_at);
CREATE INDEX telegram_link_attempts_requester_created
  ON telegram_link_attempts (requester_hash, created_at);
CREATE INDEX telegram_link_attempts_telegram_user
  ON telegram_link_attempts (telegram_user_id, status);
CREATE INDEX telegram_link_attempts_expiry
  ON telegram_link_attempts (expires_at);

CREATE TABLE telegram_links (
  -- One link per phone and one link per Telegram user, enforced by the
  -- database. Re-linking or transferring a link is not possible through
  -- the Worker; recovery is a separate, later product flow.
  phone_e164 TEXT PRIMARY KEY CHECK (
    substr(phone_e164, 1, 1) = '+'
    AND length(phone_e164) BETWEEN 8 AND 16
    AND phone_e164 NOT GLOB '*[^0-9+]*'
  ),
  telegram_user_id INTEGER NOT NULL UNIQUE,
  telegram_chat_id INTEGER NOT NULL,
  -- When Telegram contact proof was accepted (contact.user_id equalled the
  -- sender and the normalized number matched the link attempt).
  contact_verified_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

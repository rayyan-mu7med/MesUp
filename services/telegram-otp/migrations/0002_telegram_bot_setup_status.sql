-- Non-secret result of the last Telegram bot setup check (Cloudflare D1).
--
-- Written only by the Worker's scheduled (cron) handler in src/bot-setup.ts.
-- The checked-in Wrangler config declares an empty cron list, so deploying
-- it without a --triggers override clears remote cron triggers; setup uses
-- a temporary Cloudflare trigger added after deployment and removed
-- manually. There is no Worker HTTP route for setup or this table; an operator
-- reads it through Cloudflare/D1 tooling. One row, overwritten on every
-- check. The bot token, the webhook secret, and Telegram error bodies are
-- never stored here: failures are fixed codes from the closed list below,
-- plus the numeric HTTP status for provider/malformed-response failures.
-- Timestamps
-- are Unix epoch milliseconds (UTC), as in 0001.

CREATE TABLE telegram_bot_setup_status (
  -- Single-row table: the latest check replaces the previous one.
  id INTEGER PRIMARY KEY CHECK (id = 1),
  ok INTEGER NOT NULL CHECK (ok IN (0, 1)),
  -- Username Telegram itself reported for the token, once its format was
  -- validated. NULL when getMe never produced a usable username. Kept on a
  -- username mismatch so an operator can see which bot the token belongs to.
  bot_username TEXT CHECK (
    bot_username IS NULL
    OR (length(bot_username) BETWEEN 5 AND 32
        AND bot_username NOT GLOB '*[^A-Za-z0-9_]*')
  ),
  -- The webhook URL only after getWebhookInfo confirmed it exactly.
  -- NULL on every failure; an unconfirmed or foreign URL is never stored.
  webhook_url TEXT,
  error_code TEXT CHECK (error_code IS NULL OR error_code IN (
    'token_rejected',
    'get_me_failed',
    'username_mismatch',
    'set_webhook_failed',
    'get_webhook_info_failed',
    'webhook_url_mismatch',
    'network_failed',
    'invalid_response'
  )),
  -- Numeric Telegram HTTP status for provider/response failures, else NULL.
  http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
  checked_at INTEGER NOT NULL,
  CHECK (
    (ok = 1 AND error_code IS NULL AND http_status IS NULL
      AND bot_username IS NOT NULL AND webhook_url IS NOT NULL)
    OR (ok = 0 AND error_code IS NOT NULL AND webhook_url IS NULL)
  )
);

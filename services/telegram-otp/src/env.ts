import type { SafeHookEvent } from "./send-sms-hook";

/**
 * Worker bindings, secrets, and non-secret variables.
 *
 * Secrets (set with `wrangler secret put` or the dashboard, never in Git):
 * - TELEGRAM_BOT_TOKEN: BotFather token for the MesUp bot.
 * - SUPABASE_AUTH_HOOK_SECRET: Send SMS Hook secret (`v1,whsec_...`, its
 *   base64 portion, or several base64 secrets separated by `|`).
 * - TELEGRAM_WEBHOOK_SECRET: the `secret_token` given to Telegram
 *   `setWebhook` (1-256 characters of A-Z, a-z, 0-9, `_`, `-`).
 *
 * Non-secret variables (wrangler.jsonc `vars`):
 * - TELEGRAM_BOT_USERNAME: bot username without `@` (default Massuppbot).
 * - ALLOWED_ORIGINS: comma-separated exact web origins allowed to create
 *   link attempts cross-origin, e.g. `https://mesup.example`. Empty means
 *   same-origin only; there is deliberately no `*` option.
 */
export interface WorkerEnv {
  DB?: D1Database;
  TELEGRAM_BOT_TOKEN?: string;
  SUPABASE_AUTH_HOOK_SECRET?: string;
  TELEGRAM_WEBHOOK_SECRET?: string;
  TELEGRAM_BOT_USERNAME?: string;
  ALLOWED_ORIGINS?: string;
  // Internal team login (preview/dev only, default off). See
  // src/internal-team-login.ts and docs/internal-team-login.md.
  INTERNAL_TEAM_LOGIN_ENABLED?: string;
  INTERNAL_TEAM_ALLOWED_ORIGINS?: string;
  INTERNAL_TEAM_USERNAMES?: string;
  SUPABASE_URL?: string;
  SUPABASE_SERVICE_ROLE_KEY?: string;
  INTERNAL_TEAM_AUDIT_SECRET?: string;
  // Gates minting one-time team password setup links (preview Worker).
  INTERNAL_TEAM_ADMIN_SECRET?: string;
}

/** The Worker with every binding and secret the real routes require. */
export interface ConfiguredEnv extends WorkerEnv {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  SUPABASE_AUTH_HOOK_SECRET: string;
  TELEGRAM_WEBHOOK_SECRET: string;
}

/**
 * Fixed event names only. Nothing derived from a phone number, OTP code,
 * token, request body, or provider error may ever be logged.
 */
export type SafeEvent =
  | SafeHookEvent
  | "link_attempt_created"
  | "link_attempt_rejected"
  | "link_rate_limited"
  | "telegram_update_rejected"
  | "telegram_link_completed"
  | "telegram_link_rejected"
  | "telegram_delivery_failed"
  | "bot_setup_succeeded"
  | "bot_setup_failed";

/** Injectable runtime pieces so tests never touch the network or clock. */
export interface RuntimeDependencies {
  fetchFn?: typeof fetch;
  now?: () => number;
  logSafeEvent?: (event: SafeEvent) => void;
}

export interface ResolvedRuntime {
  fetchFn: typeof fetch;
  now: () => number;
  log: (event: SafeEvent) => void;
}

export function resolveRuntime(dependencies: RuntimeDependencies = {}): ResolvedRuntime {
  return {
    // Wrapped, never the bare global: calling an extracted fetch with a
    // foreign receiver throws in the Workers runtime.
    fetchFn: dependencies.fetchFn ?? ((input, init) => fetch(input, init)),
    now: dependencies.now ?? Date.now,
    log:
      dependencies.logSafeEvent ??
      ((event) => {
        console.log(JSON.stringify({ event }));
      }),
  };
}

function nonEmpty(value: string | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Every route except GET /health stays closed (404) unless the D1 binding
 * and all three secrets are present. A partially configured deployment
 * must never expose a half-working auth surface.
 */
export function configuredEnv(env: WorkerEnv): ConfiguredEnv | null {
  if (
    !env.DB ||
    !nonEmpty(env.TELEGRAM_BOT_TOKEN) ||
    !nonEmpty(env.SUPABASE_AUTH_HOOK_SECRET) ||
    !nonEmpty(env.TELEGRAM_WEBHOOK_SECRET)
  ) {
    return null;
  }
  // Trimmed: a secret pasted into a dashboard often carries a newline.
  return {
    ...env,
    DB: env.DB,
    TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN.trim(),
    SUPABASE_AUTH_HOOK_SECRET: env.SUPABASE_AUTH_HOOK_SECRET.trim(),
    TELEGRAM_WEBHOOK_SECRET: env.TELEGRAM_WEBHOOK_SECRET.trim(),
  };
}

const DEFAULT_BOT_USERNAME = "Massuppbot";

/** Telegram username shape: 5-32 characters, letters, digits, underscores,
 * starting with a letter. Shared by link links and bot setup verification. */
export const BOT_USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_]{4,31}$/;

/**
 * The expected bot username: the non-secret TELEGRAM_BOT_USERNAME variable
 * when it is a valid username, otherwise the documented default. A typo in
 * the variable falls back instead of pointing links or setup at garbage.
 */
export function botUsername(env: WorkerEnv): string {
  const configured = env.TELEGRAM_BOT_USERNAME?.trim();
  return configured && BOT_USERNAME_PATTERN.test(configured) ? configured : DEFAULT_BOT_USERNAME;
}

export function jsonResponse(
  body: unknown,
  status: number,
  headers: Record<string, string> = {},
): Response {
  return Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
}

/** True when the declared body size alone already exceeds the limit. */
export function declaredBodyTooLarge(request: Request, maxBytes: number): boolean {
  const declared = Number(request.headers.get("content-length"));
  return Number.isFinite(declared) && declared > maxBytes;
}

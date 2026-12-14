import {
  BOT_USERNAME_PATTERN,
  botUsername,
  type ConfiguredEnv,
  configuredEnv,
  type ResolvedRuntime,
  resolveRuntime,
  type RuntimeDependencies,
  type WorkerEnv,
} from "./env";

/**
 * Telegram bot setup, exposed in this Worker only through its scheduled
 * (cron) handler. There is deliberately no Worker HTTP route for this,
 * public or admin. wrangler.jsonc declares an explicitly empty cron list:
 * a Wrangler deploy using that config without a --triggers override
 * removes the Worker's Cloudflare cron triggers, while omitting triggers
 * would leave remote schedules untouched. The intended procedure is to
 * deploy first, then have an operator add a temporary Cloudflare cron
 * trigger, and remove that trigger manually once the status is settled.
 * Any redeploy with the checked-in config and no --triggers override clears it. Until removal, every
 * firing of a configured trigger runs another idempotent check.
 *
 * When the Worker is fully configured (D1 binding plus all three secrets),
 * one check does, in order:
 *   1. getMe, and the username Telegram reports must match the expected
 *      TELEGRAM_BOT_USERNAME case-insensitively. A token for some other bot
 *      stops here; its webhook is never touched.
 *   2. setWebhook to the fixed documented Worker origin below, with the
 *      TELEGRAM_WEBHOOK_SECRET as secret_token and allowed_updates limited
 *      to ["message"]. The origin is a constant, never taken from an
 *      incoming request or a variable, so the secret_token can only ever be
 *      registered for this Worker's own webhook.
 *   3. getWebhookInfo, and the reported URL must equal that webhook URL.
 *
 * The non-secret outcome overwrites the single row of
 * telegram_bot_setup_status (migrations/0002). The bot token appears only
 * in Telegram API request URLs, the webhook secret only in the setWebhook
 * body, and neither is stored or logged. Non-2xx bodies are never read,
 * and a 2xx payload is looked at only for its ok flag and result:
 * failures become fixed codes from the closed list below, plus the numeric
 * HTTP status for provider or malformed-response failures. Logs are fixed
 * event names.
 *
 * Re-running is idempotent (the same webhook is registered again), which
 * is what makes a temporary repeating schedule safe until it is removed.
 */

/**
 * The deployed dev spike Worker's own origin. Changing the Worker name or
 * moving to a production domain means changing this constant deliberately,
 * in code review, never at request or configuration time.
 */
export const WORKER_ORIGIN = "https://mesup-auth-spike-dev.rayyan-mu.workers.dev";
export const BOT_SETUP_WEBHOOK_URL = `${WORKER_ORIGIN}/telegram/webhook`;

const TELEGRAM_TIMEOUT_MS = 10_000;

/** Closed failure list, mirrored by the CHECK in migrations/0002. */
export type BotSetupErrorCode =
  | "token_rejected"
  | "get_me_failed"
  | "username_mismatch"
  | "set_webhook_failed"
  | "get_webhook_info_failed"
  | "webhook_url_mismatch"
  | "network_failed"
  | "invalid_response";

export interface BotSetupOutcome {
  ok: boolean;
  botUsername: string | null;
  webhookUrl: string | null;
  errorCode: BotSetupErrorCode | null;
  httpStatus: number | null;
  checkedAtMs: number;
}

type TelegramCall =
  | { kind: "ok"; result: unknown; status: number }
  | { kind: "http_error"; status: number }
  | { kind: "api_error"; status: number }
  | { kind: "network" }
  | { kind: "invalid"; status: number };

/**
 * One Bot API call. A non-2xx body is never read, a thrown fetch (whose
 * message can contain the token-bearing URL) is discarded whole, and only
 * the `ok` flag and `result` of a 2xx JSON payload are ever looked at.
 */
async function callTelegram(
  runtime: ResolvedRuntime,
  botToken: string,
  method: string,
  body?: unknown,
): Promise<TelegramCall> {
  let response: Response;
  try {
    response = await runtime.fetchFn(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: body === undefined ? "GET" : "POST",
      signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS),
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch {
    return { kind: "network" };
  }
  if (!response.ok) return { kind: "http_error", status: response.status };
  const payload: unknown = await response.json().catch(() => null);
  if (typeof payload !== "object" || payload === null) {
    return { kind: "invalid", status: response.status };
  }
  const record = payload as Record<string, unknown>;
  if (record.ok === false) return { kind: "api_error", status: response.status };
  if (record.ok !== true || !("result" in record)) {
    return { kind: "invalid", status: response.status };
  }
  return { kind: "ok", result: record.result, status: response.status };
}

function failure(
  errorCode: BotSetupErrorCode,
  options: { botUsername?: string | null; httpStatus?: number | null } = {},
): Omit<BotSetupOutcome, "checkedAtMs"> {
  return {
    ok: false,
    botUsername: options.botUsername ?? null,
    webhookUrl: null,
    errorCode,
    httpStatus: options.httpStatus ?? null,
  };
}

/** Map a failed call to this step's fixed code; network and malformed
 * responses keep their own codes so an operator can tell them apart. */
function callFailure(
  call: Exclude<TelegramCall, { kind: "ok" }>,
  stepCode: BotSetupErrorCode,
  reportedUsername: string | null = null,
): Omit<BotSetupOutcome, "checkedAtMs"> {
  if (call.kind === "network") return failure("network_failed", { botUsername: reportedUsername });
  if (call.kind === "invalid") {
    return failure("invalid_response", { botUsername: reportedUsername, httpStatus: call.status });
  }
  return failure(stepCode, { botUsername: reportedUsername, httpStatus: call.status });
}

async function checkBot(
  env: ConfiguredEnv,
  runtime: ResolvedRuntime,
): Promise<Omit<BotSetupOutcome, "checkedAtMs">> {
  // A BotFather token is "<numeric bot id>:<secret>". Anything else (a
  // username, a URL, quotes, or embedded whitespace from a dashboard paste)
  // is rejected here instead of becoming a malformed request URL that
  // fetch throws on, which would be indistinguishable from a network fault.
  if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(env.TELEGRAM_BOT_TOKEN)) {
    return failure("token_rejected");
  }
  const me = await callTelegram(runtime, env.TELEGRAM_BOT_TOKEN, "getMe");
  if (me.kind !== "ok") {
    // Telegram answers a bad or revoked token with 401 or 404.
    const rejected = me.kind === "http_error" && (me.status === 401 || me.status === 404);
    return callFailure(me, rejected ? "token_rejected" : "get_me_failed");
  }
  const reported =
    typeof me.result === "object" && me.result !== null
      ? (me.result as Record<string, unknown>).username
      : undefined;
  if (typeof reported !== "string" || !BOT_USERNAME_PATTERN.test(reported)) {
    return failure("invalid_response", { httpStatus: me.status });
  }
  if (reported.toLowerCase() !== botUsername(env).toLowerCase()) {
    return failure("username_mismatch", { botUsername: reported });
  }

  const set = await callTelegram(runtime, env.TELEGRAM_BOT_TOKEN, "setWebhook", {
    url: BOT_SETUP_WEBHOOK_URL,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message"],
  });
  if (set.kind !== "ok") return callFailure(set, "set_webhook_failed", reported);
  if (set.result !== true) {
    return failure("invalid_response", { botUsername: reported, httpStatus: set.status });
  }

  const info = await callTelegram(runtime, env.TELEGRAM_BOT_TOKEN, "getWebhookInfo");
  if (info.kind !== "ok") return callFailure(info, "get_webhook_info_failed", reported);
  const url =
    typeof info.result === "object" && info.result !== null
      ? (info.result as Record<string, unknown>).url
      : undefined;
  if (typeof url !== "string") {
    return failure("invalid_response", { botUsername: reported, httpStatus: info.status });
  }
  if (url !== BOT_SETUP_WEBHOOK_URL) {
    return failure("webhook_url_mismatch", { botUsername: reported });
  }
  return {
    ok: true,
    botUsername: reported,
    webhookUrl: BOT_SETUP_WEBHOOK_URL,
    errorCode: null,
    httpStatus: null,
  };
}

async function recordOutcome(db: D1Database, outcome: BotSetupOutcome): Promise<void> {
  await db
    .prepare(
      `INSERT INTO telegram_bot_setup_status
         (id, ok, bot_username, webhook_url, error_code, http_status, checked_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET
         ok = excluded.ok,
         bot_username = excluded.bot_username,
         webhook_url = excluded.webhook_url,
         error_code = excluded.error_code,
         http_status = excluded.http_status,
         checked_at = excluded.checked_at`,
    )
    .bind(
      outcome.ok ? 1 : 0,
      outcome.botUsername,
      outcome.webhookUrl,
      outcome.errorCode,
      outcome.httpStatus,
      outcome.checkedAtMs,
    )
    .run();
}

/**
 * Run one setup check and record it. Returns null, with zero network and
 * zero database writes, unless the Worker is fully configured. A database
 * failure throws a fixed error (never provider text) so the cron run is
 * visibly failed instead of silently unrecorded; the status table is
 * probed before any Telegram call, so a missing migration fails before
 * the webhook is touched rather than after.
 */
export async function runBotSetup(
  env: WorkerEnv = {},
  dependencies: RuntimeDependencies = {},
): Promise<BotSetupOutcome | null> {
  const configured = configuredEnv(env);
  if (!configured) return null;
  const runtime = resolveRuntime(dependencies);

  try {
    await configured.DB.prepare("SELECT id FROM telegram_bot_setup_status LIMIT 1").first();
  } catch {
    runtime.log("bot_setup_failed");
    throw new Error("bot_setup_status_unavailable");
  }

  const outcome: BotSetupOutcome = {
    ...(await checkBot(configured, runtime)),
    checkedAtMs: runtime.now(),
  };
  try {
    await recordOutcome(configured.DB, outcome);
  } catch {
    runtime.log("bot_setup_failed");
    throw new Error("bot_setup_status_write_failed");
  }
  runtime.log(outcome.ok ? "bot_setup_succeeded" : "bot_setup_failed");
  return outcome;
}

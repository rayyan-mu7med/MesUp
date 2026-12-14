import { APP_NAME } from "@mesup/shared";
import { runBotSetup } from "./bot-setup";
import {
  configuredEnv,
  jsonResponse,
  resolveRuntime,
  type RuntimeDependencies,
  type WorkerEnv,
} from "./env";
import {
  D1TeamLoginStore,
  handleInternalTeamLogin,
  INTERNAL_TEAM_LOGIN_PATH,
} from "./internal-team-login";
import { handleLinkAttempts, LINK_ATTEMPTS_PATH } from "./link-attempts";
import { handleSendSmsHook, SEND_SMS_HOOK_PATH } from "./send-sms-hook";
import { LinkStore } from "./store";
import { createTelegramClient, otpMessage } from "./telegram";
import { handleTelegramWebhook, TELEGRAM_WEBHOOK_PATH } from "./telegram-webhook";

export type { RuntimeDependencies, SafeEvent, WorkerEnv } from "./env";
export { LINK_ATTEMPTS_PATH } from "./link-attempts";
export type { SafeHookEvent, SendSmsHookDependencies } from "./send-sms-hook";
export { SEND_SMS_HOOK_PATH } from "./send-sms-hook";
export { TELEGRAM_WEBHOOK_PATH } from "./telegram-webhook";

/**
 * MesUp Telegram linking and OTP delivery Worker.
 *
 * GET /health always answers. Every other route is closed with the same
 * 404 unless the D1 binding and all three secrets are configured
 * (TELEGRAM_BOT_TOKEN, SUPABASE_AUTH_HOOK_SECRET, TELEGRAM_WEBHOOK_SECRET),
 * so the currently deployed health-only spike stays health-only until a
 * deliberate deployment provides them.
 *
 * Routes when configured:
 * - POST /link-attempts: create a short-lived, one-time Telegram link
 *   attempt for an E.164 phone and return the bot /start link.
 * - POST /telegram/webhook: Telegram updates; contact proof completes a
 *   link in D1.
 * - POST /hooks/supabase/send-sms: Supabase Send SMS Hook; Supabase owns
 *   the OTP and session, this Worker only delivers the code to the linked
 *   Telegram chat. No OTP is stored or logged.
 *
 * The scheduled (cron) handler is the Worker's only bot setup path: no
 * Worker HTTP route, public or admin, exposes it. The checked-in Wrangler
 * config has an explicitly empty cron list, so deploying it without a
 * --triggers override clears Cloudflare cron triggers; setup is then run
 * by a temporary trigger an operator adds after deployment and removes
 * manually. It verifies the bot token belongs to the expected bot,
 * registers the webhook, and records a non-secret status row in D1. See
 * src/bot-setup.ts.
 */
export async function handleRequest(
  request: Request,
  env: WorkerEnv = {},
  dependencies: RuntimeDependencies = {},
): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (request.method === "GET" && pathname === "/health") {
    return jsonResponse({ service: APP_NAME, status: "foundation" }, 200);
  }

  const configured = configuredEnv(env);
  if (!configured) return jsonResponse({ error: "not_found" }, 404);

  const runtime = resolveRuntime(dependencies);
  const store = new LinkStore(configured.DB);

  if (pathname === INTERNAL_TEAM_LOGIN_PATH) {
    return handleInternalTeamLogin(
      request,
      configured,
      new D1TeamLoginStore(configured.DB),
      runtime,
    );
  }
  if (pathname === LINK_ATTEMPTS_PATH) {
    return handleLinkAttempts(request, configured, store, runtime);
  }
  if (pathname === TELEGRAM_WEBHOOK_PATH) {
    const telegram = createTelegramClient(configured.TELEGRAM_BOT_TOKEN, runtime.fetchFn);
    return handleTelegramWebhook(request, configured, store, telegram, runtime);
  }
  if (pathname === SEND_SMS_HOOK_PATH) {
    const telegram = createTelegramClient(configured.TELEGRAM_BOT_TOKEN, runtime.fetchFn);
    return handleSendSmsHook(request, {
      hookSecrets: configured.SUPABASE_AUTH_HOOK_SECRET,
      findTelegramChatByPhone: (phoneE164) => store.findChatByPhone(phoneE164),
      deliverTelegramOtp: ({ chatId, otp, signal }) =>
        telegram.sendMessage({ chatId, text: otpMessage(otp), signal }),
      nowSeconds: () => Math.floor(runtime.now() / 1000),
      logSafeEvent: runtime.log,
    });
  }

  return jsonResponse({ error: "not_found" }, 404);
}

/**
 * Cron entry point: one bot setup check per scheduled event. With
 * incomplete configuration it makes no network call and writes nothing.
 * wrangler.jsonc explicitly declares no cron schedules, so a Wrangler
 * deploy without a --triggers override clears remote cron triggers; the
 * temporary Cloudflare trigger used for setup is added after deployment
 * and must be removed manually when setup is settled.
 */
export async function handleScheduled(
  env: WorkerEnv = {},
  dependencies: RuntimeDependencies = {},
): Promise<void> {
  await runBotSetup(env, dependencies);
}

export default {
  fetch: (request: Request, env: WorkerEnv) => handleRequest(request, env),
  scheduled: (_controller: ScheduledController, env: WorkerEnv) => handleScheduled(env),
} satisfies ExportedHandler<WorkerEnv>;

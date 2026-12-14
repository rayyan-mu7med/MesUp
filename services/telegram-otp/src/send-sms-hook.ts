import { normalizeProviderPhone } from "./phone";
import { verifyStandardWebhook } from "./standard-webhooks";

export const SEND_SMS_HOOK_PATH = "/hooks/supabase/send-sms";
const MAX_BODY_BYTES = 20 * 1024;
const DELIVERY_TIMEOUT_MS = 2_500;

export type SafeHookEvent =
  "hook_rejected" | "hook_unlinked" | "hook_delivered" | "hook_delivery_failed";

export interface SendSmsHookDependencies {
  /** Server secret only. Never provide this from browser code. */
  hookSecrets: string;
  findTelegramChatByPhone: (phoneE164: string) => Promise<string | null>;
  deliverTelegramOtp: (input: {
    chatId: string;
    otp: string;
    signal: AbortSignal;
  }) => Promise<void>;
  nowSeconds?: () => number;
  logSafeEvent?: (event: SafeHookEvent) => void;
}

function json(body: unknown, status: number, headers: Record<string, string> = {}): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "no-store", ...headers },
  });
}

function hookError(status: number, message: string, headers?: Record<string, string>): Response {
  return json({ error: { http_code: status, message } }, status, headers);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePayload(rawBody: string): { phone: string; otp: string } | null {
  let value: unknown;
  try {
    value = JSON.parse(rawBody);
  } catch {
    return null;
  }
  if (!isRecord(value) || !isRecord(value.user) || !isRecord(value.sms)) return null;
  const phone = normalizeProviderPhone(value.user.phone);
  const otp = value.sms.otp;
  if (!phone) return null;
  if (typeof otp !== "string" || !/^\d{6}$/.test(otp)) return null;
  return { phone, otp };
}

/**
 * Local auth-spike handler for Supabase's Send SMS Hook.
 *
 * Supabase owns the OTP and session. This handler only verifies the signed
 * request, looks up an already verified Telegram link, and delegates
 * delivery. It never logs the phone, OTP, body, headers, or provider errors.
 * An unlinked phone gets the same empty success as a delivered one so the
 * hook does not reveal whether an account or link exists.
 */
export async function handleSendSmsHook(
  request: Request,
  dependencies: SendSmsHookDependencies,
): Promise<Response> {
  const log = dependencies.logSafeEvent ?? (() => undefined);
  if (request.method !== "POST") {
    log("hook_rejected");
    return hookError(400, "Invalid webhook request.");
  }

  const body = await request.arrayBuffer();
  if (body.byteLength === 0 || body.byteLength > MAX_BODY_BYTES) {
    log("hook_rejected");
    return hookError(400, "Invalid webhook request.");
  }
  const rawBody = new TextDecoder().decode(body);
  const valid = await verifyStandardWebhook({
    headers: request.headers,
    rawBody,
    secrets: dependencies.hookSecrets,
    nowSeconds: dependencies.nowSeconds?.() ?? Math.floor(Date.now() / 1000),
  });
  const payload = valid ? parsePayload(rawBody) : null;
  if (!payload) {
    log("hook_rejected");
    return hookError(400, "Invalid webhook request.");
  }

  try {
    const chatId = await dependencies.findTelegramChatByPhone(payload.phone);
    if (!chatId) {
      log("hook_unlinked");
      return json({}, 200);
    }
    await dependencies.deliverTelegramOtp({
      chatId,
      otp: payload.otp,
      signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
    });
  } catch {
    log("hook_delivery_failed");
    return hookError(503, "Message delivery is temporarily unavailable.", {
      "retry-after": "2",
    });
  }

  log("hook_delivered");
  return json({}, 200);
}

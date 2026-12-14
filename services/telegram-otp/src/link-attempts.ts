import { hmacSha256Hex, randomLinkToken, sha256Hex } from "./crypto";
import {
  botUsername,
  type ConfiguredEnv,
  declaredBodyTooLarge,
  jsonResponse,
  type ResolvedRuntime,
} from "./env";
import { normalizeClaimedPhone } from "./phone";
import type { LinkStore } from "./store";

export const LINK_ATTEMPTS_PATH = "/link-attempts";

const MAX_BODY_BYTES = 1024;
const ATTEMPT_TTL_MS = 10 * 60 * 1000;
const RATE_WINDOW_MS = 15 * 60 * 1000;
const PHONE_ATTEMPTS_PER_WINDOW = 3;
const REQUESTER_ATTEMPTS_PER_WINDOW = 10;

/**
 * Narrow CORS: same-origin always, plus the exact origins listed in the
 * non-secret ALLOWED_ORIGINS variable. A request without an Origin header
 * (not a browser) is allowed through to the rate limits but gets no CORS
 * headers; a browser origin that is not listed is refused outright.
 * There is deliberately no "*" mode.
 */
function corsOrigin(
  request: Request,
  env: ConfiguredEnv,
): { allowed: boolean; origin: string | null } {
  const origin = request.headers.get("origin");
  if (!origin) return { allowed: true, origin: null };
  const listed = (env.ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const allowed = origin === new URL(request.url).origin || listed.includes(origin);
  return { allowed, origin: allowed ? origin : null };
}

function corsHeaders(origin: string | null): Record<string, string> {
  return origin ? { "access-control-allow-origin": origin, vary: "Origin" } : {};
}

/**
 * POST /link-attempts  { "phone": "+2010..." }
 *   201 { "telegram_url": "https://t.me/Massuppbot?start=...", "expires_at": "..." }
 *   400 invalid_request | 403 forbidden_origin | 429 rate_limited | 503
 *
 * The response is identical whether or not the phone has an account or an
 * existing link: an attempt is always created and the truth is decided
 * later, inside the bot, by Telegram contact proof. The phone number is
 * never echoed back or logged.
 */
export async function handleLinkAttempts(
  request: Request,
  env: ConfiguredEnv,
  store: LinkStore,
  runtime: ResolvedRuntime,
): Promise<Response> {
  const cors = corsOrigin(request, env);
  if (!cors.allowed) {
    runtime.log("link_attempt_rejected");
    return jsonResponse({ error: "forbidden_origin" }, 403);
  }
  if (request.method === "OPTIONS") {
    if (!cors.origin) return jsonResponse({ error: "not_found" }, 404);
    return new Response(null, {
      status: 204,
      headers: {
        ...corsHeaders(cors.origin),
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "content-type",
        "access-control-max-age": "600",
        "cache-control": "no-store",
      },
    });
  }
  if (request.method !== "POST")
    return jsonResponse({ error: "not_found" }, 404, corsHeaders(cors.origin));

  const contentType = request.headers.get("content-type") ?? "";
  const body = declaredBodyTooLarge(request, MAX_BODY_BYTES)
    ? new ArrayBuffer(MAX_BODY_BYTES + 1)
    : await request.arrayBuffer();
  let phone: string | null = null;
  if (
    contentType.toLowerCase().startsWith("application/json") &&
    body.byteLength <= MAX_BODY_BYTES
  ) {
    try {
      const parsed: unknown = JSON.parse(new TextDecoder().decode(body));
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        phone = normalizeClaimedPhone((parsed as Record<string, unknown>).phone);
      }
    } catch {
      phone = null;
    }
  }
  if (!phone) {
    runtime.log("link_attempt_rejected");
    return jsonResponse({ error: "invalid_request" }, 400, corsHeaders(cors.origin));
  }

  const nowMs = runtime.now();
  const token = randomLinkToken();
  // Cloudflare sets CF-Connecting-IP on the edge; locally it may be absent,
  // in which case all such requests share one conservative bucket.
  const requester = request.headers.get("cf-connecting-ip") ?? "unknown";
  let created: boolean;
  try {
    created = await store.createAttempt({
      tokenHash: await sha256Hex(token),
      phoneE164: phone,
      requesterHash: await hmacSha256Hex(
        env.TELEGRAM_WEBHOOK_SECRET,
        "mesup-link-requester",
        requester,
      ),
      nowMs,
      expiresAtMs: nowMs + ATTEMPT_TTL_MS,
      windowStartMs: nowMs - RATE_WINDOW_MS,
      phoneLimit: PHONE_ATTEMPTS_PER_WINDOW,
      requesterLimit: REQUESTER_ATTEMPTS_PER_WINDOW,
    });
  } catch {
    runtime.log("link_attempt_rejected");
    return jsonResponse({ error: "temporarily_unavailable" }, 503, corsHeaders(cors.origin));
  }
  if (!created) {
    runtime.log("link_rate_limited");
    return jsonResponse({ error: "rate_limited" }, 429, {
      ...corsHeaders(cors.origin),
      "retry-after": "60",
    });
  }

  runtime.log("link_attempt_created");
  return jsonResponse(
    {
      telegram_url: `https://t.me/${botUsername(env)}?start=${token}`,
      expires_at: new Date(nowMs + ATTEMPT_TTL_MS).toISOString(),
    },
    201,
    corsHeaders(cors.origin),
  );
}

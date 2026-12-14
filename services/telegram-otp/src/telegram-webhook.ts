import { constantTimeEqual, sha256Hex } from "./crypto";
import {
  type ConfiguredEnv,
  declaredBodyTooLarge,
  jsonResponse,
  type ResolvedRuntime,
} from "./env";
import { normalizeProviderPhone } from "./phone";
import type { LinkStore } from "./store";
import { BOT_MESSAGES, type TelegramClient } from "./telegram";

export const TELEGRAM_WEBHOOK_PATH = "/telegram/webhook";

const MAX_BODY_BYTES = 64 * 1024;
const SEND_TIMEOUT_MS = 5_000;
const START_WITH_TOKEN = /^\/start(?:@[A-Za-z0-9_]+)?\s+([A-Za-z0-9_-]{43})$/;

interface PrivateMessage {
  telegramUserId: number;
  telegramChatId: number;
  text: string | null;
  contact: Record<string, unknown> | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeId(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
}

/** Only a fresh message from a human in a private chat can drive linking. */
function parsePrivateMessage(update: unknown): PrivateMessage | null {
  if (!isRecord(update) || !isRecord(update.message)) return null;
  const message = update.message;
  if (!isRecord(message.chat) || message.chat.type !== "private") return null;
  if (!isRecord(message.from) || message.from.is_bot === true) return null;
  const telegramUserId = safeId(message.from.id);
  const telegramChatId = safeId(message.chat.id);
  if (telegramUserId === null || telegramChatId === null) return null;
  return {
    telegramUserId,
    telegramChatId,
    text: typeof message.text === "string" ? message.text : null,
    contact: isRecord(message.contact) ? message.contact : null,
  };
}

/**
 * POST /telegram/webhook
 *
 * The X-Telegram-Bot-Api-Secret-Token header must match
 * TELEGRAM_WEBHOOK_SECRET (constant-time). After that, malformed or
 * irrelevant updates get 200 so Telegram does not retry them forever;
 * database or delivery failures get 503 so Telegram does retry, and every
 * transition is idempotent or conditional enough to survive that retry.
 *
 * Linking proof is Telegram's own contact sharing, never typed text:
 * the chat must be private, contact.user_id must equal the sender, and
 * the normalized number must equal the claimed attempt's number. A failed
 * proof burns the attempt. Bot replies are generic Arabic and never say
 * which check failed or whether an account or link exists.
 */
export async function handleTelegramWebhook(
  request: Request,
  env: ConfiguredEnv,
  store: LinkStore,
  telegram: TelegramClient,
  runtime: ResolvedRuntime,
): Promise<Response> {
  if (request.method !== "POST") return jsonResponse({ error: "not_found" }, 404);
  const presented = request.headers.get("x-telegram-bot-api-secret-token") ?? "";
  if (!constantTimeEqual(presented, env.TELEGRAM_WEBHOOK_SECRET)) {
    runtime.log("telegram_update_rejected");
    return jsonResponse({ error: "unauthorized" }, 401);
  }

  const body = declaredBodyTooLarge(request, MAX_BODY_BYTES)
    ? new ArrayBuffer(MAX_BODY_BYTES + 1)
    : await request.arrayBuffer();
  if (body.byteLength === 0 || body.byteLength > MAX_BODY_BYTES) {
    runtime.log("telegram_update_rejected");
    return jsonResponse({ ok: true }, 200);
  }
  let update: unknown;
  try {
    update = JSON.parse(new TextDecoder().decode(body));
  } catch {
    runtime.log("telegram_update_rejected");
    return jsonResponse({ ok: true }, 200);
  }
  const message = parsePrivateMessage(update);
  if (!message) return jsonResponse({ ok: true }, 200);

  const reply = (text: string, replyMarkup?: unknown) =>
    telegram.sendMessage({
      chatId: message.telegramChatId,
      text,
      ...(replyMarkup === undefined ? {} : { replyMarkup }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
  const removeKeyboard = { remove_keyboard: true };

  try {
    if (message.contact) {
      const nowMs = runtime.now();
      const attempt = await store.findClaimedAttempt({
        telegramUserId: message.telegramUserId,
        telegramChatId: message.telegramChatId,
        nowMs,
      });
      const contactUserId = safeId(message.contact.user_id);
      const contactPhone = normalizeProviderPhone(message.contact.phone_number);
      const ownContact = contactUserId === message.telegramUserId && contactPhone !== null;

      if (!attempt) {
        // A Telegram retry of a contact we already accepted gets the same
        // success; anyone else learns nothing.
        if (ownContact && (await store.isLinkedTo(contactPhone, message.telegramUserId))) {
          await reply(BOT_MESSAGES.linked, removeKeyboard);
        } else {
          runtime.log("telegram_link_rejected");
          await reply(BOT_MESSAGES.linkFailed, removeKeyboard);
        }
        return jsonResponse({ ok: true }, 200);
      }

      if (!ownContact || contactPhone !== attempt.phoneE164) {
        await store.rejectAttempt(attempt.tokenHash);
        runtime.log("telegram_link_rejected");
        await reply(BOT_MESSAGES.linkFailed, removeKeyboard);
        return jsonResponse({ ok: true }, 200);
      }

      const outcome = await store.completeLink({
        tokenHash: attempt.tokenHash,
        phoneE164: attempt.phoneE164,
        telegramUserId: message.telegramUserId,
        telegramChatId: message.telegramChatId,
        nowMs,
      });
      if (outcome === "linked") {
        runtime.log("telegram_link_completed");
        await reply(BOT_MESSAGES.linked, removeKeyboard);
      } else {
        // Already linked to someone, or the attempt went stale mid-flight.
        // Burn it and say nothing specific; links are never transferred.
        await store.rejectAttempt(attempt.tokenHash);
        runtime.log("telegram_link_rejected");
        await reply(BOT_MESSAGES.linkFailed, removeKeyboard);
      }
      return jsonResponse({ ok: true }, 200);
    }

    const startToken = message.text ? START_WITH_TOKEN.exec(message.text.trim())?.[1] : undefined;
    if (startToken) {
      const claimed = await store.claimAttempt({
        tokenHash: await sha256Hex(startToken),
        telegramUserId: message.telegramUserId,
        telegramChatId: message.telegramChatId,
        nowMs: runtime.now(),
      });
      if (claimed) {
        await reply(BOT_MESSAGES.shareContact, {
          keyboard: [[{ text: BOT_MESSAGES.shareContactButton, request_contact: true }]],
          resize_keyboard: true,
          one_time_keyboard: true,
        });
      } else {
        runtime.log("telegram_link_rejected");
        await reply(BOT_MESSAGES.linkFailed, removeKeyboard);
      }
      return jsonResponse({ ok: true }, 200);
    }

    await reply(BOT_MESSAGES.startFromMesUp);
    return jsonResponse({ ok: true }, 200);
  } catch {
    // Database or Telegram delivery failure: no detail out, and 503 so
    // Telegram retries the update instead of dropping it.
    runtime.log("telegram_delivery_failed");
    return jsonResponse({ error: "temporarily_unavailable" }, 503);
  }
}

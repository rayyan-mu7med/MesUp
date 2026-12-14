import { describe, expect, it, vi } from "vitest";
import {
  handleSendSmsHook,
  SEND_SMS_HOOK_PATH,
  type SendSmsHookDependencies,
} from "../src/send-sms-hook";

const NOW = 1_800_000_000;
const PHONE = "+15550102030";
const OTP = "123456";
const keyBytes = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
const encodedSecret = btoa(String.fromCharCode(...keyBytes));
const HOOK_SECRET = `v1,whsec_${encodedSecret}`;

async function signedRequest(
  options: { timestamp?: number; body?: string; signature?: string } = {},
): Promise<Request> {
  const timestamp = String(options.timestamp ?? NOW);
  const body =
    options.body ?? JSON.stringify({ user: { id: "test-user", phone: PHONE }, sms: { otp: OTP } });
  let signature = options.signature;
  if (!signature) {
    const key = await crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signed = new TextEncoder().encode(`msg_test.${timestamp}.${body}`);
    const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
    signature = `v1,${btoa(String.fromCharCode(...digest))}`;
  }
  return new Request(`https://mesup.invalid${SEND_SMS_HOOK_PATH}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": "msg_test",
      "webhook-timestamp": timestamp,
      "webhook-signature": signature,
    },
    body,
  });
}

function dependencies(overrides: Partial<SendSmsHookDependencies> = {}): SendSmsHookDependencies {
  return {
    hookSecrets: HOOK_SECRET,
    findTelegramChatByPhone: async () => "chat-test",
    deliverTelegramOtp: async () => undefined,
    nowSeconds: () => NOW,
    ...overrides,
  };
}

describe("Supabase Send SMS Hook spike", () => {
  it("delivers through the injected mock for a valid signature", async () => {
    const deliver = vi.fn(async () => undefined);
    const events: string[] = [];
    const response = await handleSendSmsHook(
      await signedRequest(),
      dependencies({ deliverTelegramOtp: deliver, logSafeEvent: (event) => events.push(event) }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({});
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: "chat-test", otp: OTP }),
    );
    expect(events).toEqual(["hook_delivered"]);
    expect(events.join(" ")).not.toContain(OTP);
    expect(events.join(" ")).not.toContain(PHONE);
  });

  it("rejects a wrong signature without looking up or delivering", async () => {
    const lookup = vi.fn(async () => "chat-test");
    const deliver = vi.fn(async () => undefined);
    const response = await handleSendSmsHook(
      await signedRequest({ signature: `v1,${btoa("x".repeat(32))}` }),
      dependencies({ findTelegramChatByPhone: lookup, deliverTelegramOtp: deliver }),
    );

    expect(response.status).toBe(400);
    expect(lookup).not.toHaveBeenCalled();
    expect(deliver).not.toHaveBeenCalled();
    expect(await response.text()).not.toContain(OTP);
  });

  it("rejects an expired timestamp even with its correct signature", async () => {
    const deliver = vi.fn(async () => undefined);
    const response = await handleSendSmsHook(
      await signedRequest({ timestamp: NOW - 301 }),
      dependencies({ deliverTelegramOtp: deliver }),
    );

    expect(response.status).toBe(400);
    expect(deliver).not.toHaveBeenCalled();
  });

  it("gives an unlinked phone the same empty success and delivers nothing", async () => {
    const deliver = vi.fn(async () => undefined);
    const events: string[] = [];
    const response = await handleSendSmsHook(
      await signedRequest(),
      dependencies({
        findTelegramChatByPhone: async () => null,
        deliverTelegramOtp: deliver,
        logSafeEvent: (event) => events.push(event),
      }),
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({});
    expect(deliver).not.toHaveBeenCalled();
    expect(events).toEqual(["hook_unlinked"]);
  });

  it("turns delivery failure into a generic retryable error without leaking data", async () => {
    const events: string[] = [];
    const response = await handleSendSmsHook(
      await signedRequest(),
      dependencies({
        deliverTelegramOtp: async () => {
          throw new Error(`provider failed for ${PHONE} with ${OTP}`);
        },
        logSafeEvent: (event) => events.push(event),
      }),
    );
    const text = await response.text();

    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(text).not.toContain(OTP);
    expect(text).not.toContain(PHONE);
    expect(events).toEqual(["hook_delivery_failed"]);
    expect(events.join(" ")).not.toContain(OTP);
  });

  it("rejects malformed signed payloads generically", async () => {
    const response = await handleSendSmsHook(
      await signedRequest({ body: JSON.stringify({ user: { phone: PHONE }, sms: {} }) }),
      dependencies(),
    );
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(PHONE);
  });
});

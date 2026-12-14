import { describe, expect, it } from "vitest";
import { handleRequest, type WorkerEnv } from "../src/index";
import { BOT_MESSAGES } from "../src/telegram";
import {
  BOT_TOKEN,
  contactUpdate,
  createAttempt,
  createHarness,
  type Harness,
  HOOK_SECRET,
  linkAttemptRequest,
  signedHookRequest,
  startUpdate,
  WEBHOOK_SECRET,
  webhookRequest,
} from "./support";

const PHONE = "+15550102030";
const OTHER_PHONE = "+15550102031";
const USER = 1001;
const OTHER_USER = 2002;

async function linkFully(harness: Harness, phone = PHONE, user = USER): Promise<string> {
  const { token } = await createAttempt(harness, phone);
  await harness.request(webhookRequest(startUpdate(user, token)));
  await harness.request(
    webhookRequest(contactUpdate(user, { phone_number: phone.slice(1), user_id: user })),
  );
  return token;
}

describe("closed by default", () => {
  it("answers health and keeps every real route 404 without full configuration", async () => {
    const harness = createHarness();
    const partials: WorkerEnv[] = [
      {},
      { DB: harness.db },
      { DB: harness.db, TELEGRAM_BOT_TOKEN: BOT_TOKEN, SUPABASE_AUTH_HOOK_SECRET: HOOK_SECRET },
      { DB: harness.db, TELEGRAM_BOT_TOKEN: BOT_TOKEN, TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET },
      {
        DB: harness.db,
        SUPABASE_AUTH_HOOK_SECRET: HOOK_SECRET,
        TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      },
      {
        TELEGRAM_BOT_TOKEN: BOT_TOKEN,
        SUPABASE_AUTH_HOOK_SECRET: HOOK_SECRET,
        TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      },
      { ...harness.env, TELEGRAM_BOT_TOKEN: "  " },
    ];
    for (const env of partials) {
      const health = await handleRequest(new Request("https://w.invalid/health"), env);
      expect(health.status).toBe(200);
      for (const request of [
        linkAttemptRequest(PHONE),
        webhookRequest(startUpdate(USER, "x".repeat(43))),
        new Request("https://w.invalid/hooks/supabase/send-sms", { method: "POST", body: "{}" }),
      ]) {
        expect((await handleRequest(request, env)).status).toBe(404);
      }
    }
  });

  it("keeps unknown routes and wrong methods 404 when configured", async () => {
    const harness = createHarness();
    for (const request of [
      new Request("https://worker.mesup.invalid/messages"),
      new Request("https://worker.mesup.invalid/link-attempts"),
      new Request("https://worker.mesup.invalid/telegram/webhook"),
      new Request("https://worker.mesup.invalid/otp", { method: "POST", body: "{}" }),
    ]) {
      expect((await harness.request(request)).status).toBe(404);
    }
  });
});

describe("link attempts", () => {
  it("creates a one-time attempt, stores only hashes, and echoes no phone", async () => {
    const harness = createHarness();
    const { response, token, body } = await createAttempt(harness, PHONE);

    expect(response.status).toBe(201);
    expect(body.telegram_url).toMatch(/^https:\/\/t\.me\/Massuppbot\?start=[A-Za-z0-9_-]{43}$/);
    expect(body.expires_at).toBe(new Date(harness.nowMs + 10 * 60 * 1000).toISOString());
    expect(JSON.stringify(body)).not.toContain(PHONE);

    const [attempt] = harness.rows("SELECT * FROM telegram_link_attempts");
    expect(attempt?.phone_e164).toBe(PHONE);
    expect(String(attempt?.token_hash)).toHaveLength(64);
    expect(attempt?.token_hash).not.toBe(token);
    expect(JSON.stringify(attempt)).not.toContain(token);
    expect(JSON.stringify(attempt)).not.toContain("203.0.113.7");
    expect(harness.events).toEqual(["link_attempt_created"]);
  });

  it("answers identically for a phone that is already linked", async () => {
    const harness = createHarness();
    await linkFully(harness);
    const { response, body } = await createAttempt(harness, PHONE);
    expect(response.status).toBe(201);
    expect(Object.keys(body).sort()).toEqual(["expires_at", "telegram_url"]);
  });

  it("rejects non-E.164 phones and malformed bodies generically", async () => {
    const harness = createHarness();
    for (const phone of ["01001234567", "+0123", "phone", 123, null]) {
      const response = await harness.request(linkAttemptRequest(phone));
      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: "invalid_request" });
    }
    expect(harness.rows("SELECT * FROM telegram_link_attempts")).toHaveLength(0);
  });

  it("rate limits by phone and by requester inside the window", async () => {
    const harness = createHarness();
    for (let index = 0; index < 3; index += 1) {
      expect((await harness.request(linkAttemptRequest(PHONE))).status).toBe(201);
    }
    const limited = await harness.request(linkAttemptRequest(PHONE));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect(await limited.text()).not.toContain(PHONE);

    const byRequester = createHarness();
    for (let index = 0; index < 10; index += 1) {
      const phone = `+155501021${String(index).padStart(2, "0")}`;
      expect((await byRequester.request(linkAttemptRequest(phone))).status).toBe(201);
    }
    expect((await byRequester.request(linkAttemptRequest(OTHER_PHONE))).status).toBe(429);
  });

  it("allows same-origin and listed origins only, with no wildcard CORS", async () => {
    const harness = createHarness({ ALLOWED_ORIGINS: "https://mesup.example" });

    const forbidden = await harness.request(
      linkAttemptRequest(PHONE, { origin: "https://evil.example" }),
    );
    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("access-control-allow-origin")).toBeNull();

    const listed = await harness.request(
      linkAttemptRequest(PHONE, { origin: "https://mesup.example" }),
    );
    expect(listed.status).toBe(201);
    expect(listed.headers.get("access-control-allow-origin")).toBe("https://mesup.example");

    const preflight = await harness.request(
      new Request("https://worker.mesup.invalid/link-attempts", {
        method: "OPTIONS",
        headers: { origin: "https://mesup.example" },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-methods")).toBe("POST");

    const sameOrigin = await harness.request(
      linkAttemptRequest(OTHER_PHONE, { origin: "https://worker.mesup.invalid" }),
    );
    expect(sameOrigin.status).toBe(201);
  });
});

describe("Telegram webhook linking", () => {
  it("links through /start plus own contact proof, exactly once", async () => {
    const harness = createHarness();
    const { token } = await createAttempt(harness, PHONE);

    const started = await harness.request(webhookRequest(startUpdate(USER, token)));
    expect(started.status).toBe(200);
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.shareContact);
    expect(JSON.stringify(harness.sent.at(-1)?.replyMarkup)).toContain('"request_contact":true');

    // Telegram sends the number without "+"; it must still match.
    const contacted = await harness.request(
      webhookRequest(contactUpdate(USER, { phone_number: PHONE.slice(1), user_id: USER })),
    );
    expect(contacted.status).toBe(200);
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linked);

    const [link] = harness.rows("SELECT * FROM telegram_links");
    expect(link).toMatchObject({
      phone_e164: PHONE,
      telegram_user_id: USER,
      telegram_chat_id: USER,
      contact_verified_at: harness.nowMs,
    });
    expect(harness.rows("SELECT status FROM telegram_link_attempts")[0]?.status).toBe("consumed");

    // Replay of the consumed token fails generically; a Telegram retry of
    // the accepted contact gets the same success and creates nothing new.
    await harness.request(webhookRequest(startUpdate(USER, token)));
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linkFailed);
    await harness.request(
      webhookRequest(contactUpdate(USER, { phone_number: PHONE.slice(1), user_id: USER })),
    );
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linked);
    expect(harness.rows("SELECT * FROM telegram_links")).toHaveLength(1);
  });

  it("rejects a wrong or missing webhook secret without touching state", async () => {
    const harness = createHarness();
    const { token } = await createAttempt(harness, PHONE);
    for (const secret of ["wrong-secret", null]) {
      const response = await harness.request(webhookRequest(startUpdate(USER, token), secret));
      expect(response.status).toBe(401);
    }
    expect(harness.sent).toHaveLength(0);
    expect(
      harness.rows("SELECT telegram_user_id FROM telegram_link_attempts")[0]?.telegram_user_id,
    ).toBeNull();
  });

  it("ignores group chats and answers unknown or expired tokens generically", async () => {
    const harness = createHarness();
    const { token } = await createAttempt(harness, PHONE);

    await harness.request(webhookRequest(startUpdate(USER, token, "group")));
    expect(harness.sent).toHaveLength(0);

    await harness.request(webhookRequest(startUpdate(USER, "a".repeat(43))));
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linkFailed);

    harness.nowMs += 10 * 60 * 1000 + 1;
    await harness.request(webhookRequest(startUpdate(USER, token)));
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linkFailed);
    expect(harness.rows("SELECT * FROM telegram_links")).toHaveLength(0);
  });

  it("does not link when the contact arrives after expiry", async () => {
    const harness = createHarness();
    const { token } = await createAttempt(harness, PHONE);
    await harness.request(webhookRequest(startUpdate(USER, token)));
    harness.nowMs += 10 * 60 * 1000 + 1;
    await harness.request(
      webhookRequest(contactUpdate(USER, { phone_number: PHONE, user_id: USER })),
    );
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linkFailed);
    expect(harness.rows("SELECT * FROM telegram_links")).toHaveLength(0);
  });

  it("burns the attempt on a fake, ownerless, or mismatched contact", async () => {
    const contacts = [
      { phone_number: PHONE, user_id: OTHER_USER },
      { phone_number: PHONE },
      { phone_number: OTHER_PHONE, user_id: USER },
    ];
    for (const contact of contacts) {
      const harness = createHarness();
      const { token } = await createAttempt(harness, PHONE);
      await harness.request(webhookRequest(startUpdate(USER, token)));
      await harness.request(webhookRequest(contactUpdate(USER, contact)));
      expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linkFailed);
      expect(harness.rows("SELECT * FROM telegram_links")).toHaveLength(0);
      expect(harness.rows("SELECT status FROM telegram_link_attempts")[0]?.status).toBe("rejected");

      // Even the correct contact cannot revive a burned attempt.
      await harness.request(
        webhookRequest(contactUpdate(USER, { phone_number: PHONE, user_id: USER })),
      );
      expect(harness.rows("SELECT * FROM telegram_links")).toHaveLength(0);
    }
  });

  it("never lets another Telegram user take over a claimed attempt", async () => {
    const harness = createHarness();
    const { token } = await createAttempt(harness, PHONE);
    await harness.request(webhookRequest(startUpdate(USER, token)));
    await harness.request(webhookRequest(startUpdate(OTHER_USER, token)));
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linkFailed);

    await harness.request(
      webhookRequest(contactUpdate(USER, { phone_number: PHONE, user_id: USER })),
    );
    expect(harness.rows("SELECT telegram_user_id FROM telegram_links")[0]?.telegram_user_id).toBe(
      USER,
    );
  });

  it("never transfers or re-links a phone or a Telegram user", async () => {
    const harness = createHarness();
    await linkFully(harness);

    // Another Telegram user proving the same phone cannot take the link.
    const stolen = await createAttempt(harness, PHONE);
    await harness.request(webhookRequest(startUpdate(OTHER_USER, stolen.token)));
    await harness.request(
      webhookRequest(contactUpdate(OTHER_USER, { phone_number: PHONE, user_id: OTHER_USER })),
    );
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linkFailed);

    // The linked Telegram user cannot also claim a second phone.
    const second = await createAttempt(harness, OTHER_PHONE);
    await harness.request(webhookRequest(startUpdate(USER, second.token)));
    await harness.request(
      webhookRequest(contactUpdate(USER, { phone_number: OTHER_PHONE, user_id: USER })),
    );
    expect(harness.sent.at(-1)?.text).toBe(BOT_MESSAGES.linkFailed);

    const links = harness.rows("SELECT * FROM telegram_links");
    expect(links).toHaveLength(1);
    expect(links[0]).toMatchObject({ phone_e164: PHONE, telegram_user_id: USER });
  });

  it("returns 503 on delivery failure so Telegram retries, without detail", async () => {
    const harness = createHarness();
    const { token } = await createAttempt(harness, PHONE);
    harness.telegramFails = true;
    const response = await harness.request(webhookRequest(startUpdate(USER, token)));
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("provider detail");
  });
});

describe("Send SMS Hook wired to D1 and Telegram", () => {
  it("delivers the code only to the linked chat and leaks it nowhere else", async () => {
    const harness = createHarness();
    const token = await linkFully(harness);
    harness.sent.length = 0;

    const response = await harness.request(await signedHookRequest(harness.nowMs, PHONE, "654321"));
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({});
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]?.chatId).toBe(String(USER));
    expect(harness.sent[0]?.text).toContain("654321");
    expect(harness.sent[0]?.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/sendMessage`);

    const stored = JSON.stringify([
      harness.rows("SELECT * FROM telegram_link_attempts"),
      harness.rows("SELECT * FROM telegram_links"),
    ]);
    expect(stored).not.toContain("654321");
    expect(harness.events.join(" ")).not.toContain("654321");
    expect(harness.events.join(" ")).not.toContain(PHONE);
    expect(harness.events.join(" ")).not.toContain(token);
    expect(harness.events.at(-1)).toBe("hook_delivered");
  });

  it("matches a Hook phone sent as bare international digits", async () => {
    const harness = createHarness();
    await linkFully(harness);
    harness.sent.length = 0;
    const response = await harness.request(
      await signedHookRequest(harness.nowMs, PHONE.slice(1), "654321"),
    );
    expect(response.status).toBe(200);
    expect(harness.sent).toHaveLength(1);
    expect(harness.sent[0]?.chatId).toBe(String(USER));
  });

  it("gives an unlinked phone the same empty success and sends nothing", async () => {
    const harness = createHarness();
    const response = await harness.request(
      await signedHookRequest(harness.nowMs, OTHER_PHONE, "654321"),
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({});
    expect(harness.sent).toHaveLength(0);
  });

  it("turns Telegram failure into a generic retryable 503 without the code", async () => {
    const harness = createHarness();
    await linkFully(harness);
    harness.telegramFails = true;
    const response = await harness.request(await signedHookRequest(harness.nowMs, PHONE, "654321"));
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("2");
    const text = await response.text();
    expect(text).not.toContain("654321");
    expect(text).not.toContain(PHONE);
    expect(text).not.toContain("provider detail");
  });
});

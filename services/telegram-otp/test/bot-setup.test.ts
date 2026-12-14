import { describe, expect, it } from "vitest";
import { BOT_SETUP_WEBHOOK_URL, runBotSetup } from "../src/bot-setup";
import worker, { handleRequest, handleScheduled, type WorkerEnv } from "../src/index";
import {
  BOT_TOKEN,
  createHarness,
  type Harness,
  HOOK_SECRET,
  START_MS,
  WEBHOOK_SECRET,
} from "./support";

/**
 * Bot setup is exposed only through cron, tested with a Telegram fetch mock
 * and the real migrations on SQLite. Provider error bodies in these mocks
 * deliberately echo the test token and secret, to prove they are never
 * read into the status row or the logs.
 */

interface TelegramCall {
  method: string;
  url: string;
  body: Record<string, unknown> | null;
}

type Handler = () => Response;

function telegramMock(handlers: Record<string, Handler>): {
  calls: TelegramCall[];
  fetchFn: typeof fetch;
} {
  const calls: TelegramCall[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = url.split("/").pop() ?? "";
    calls.push({
      method,
      url,
      body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null,
    });
    const handler = handlers[method];
    if (!handler) throw new Error(`unexpected Telegram call: ${method}`);
    return handler();
  }) as typeof fetch;
  return { calls, fetchFn };
}

function happyHandlers(username = "Massuppbot"): Record<string, Handler> {
  return {
    getMe: () => Response.json({ ok: true, result: { id: 42, is_bot: true, username } }),
    setWebhook: () => Response.json({ ok: true, result: true }),
    getWebhookInfo: () =>
      Response.json({ ok: true, result: { url: BOT_SETUP_WEBHOOK_URL, pending_update_count: 0 } }),
  };
}

/** A provider failure whose body echoes both secrets, as a leak trap. */
function echoingError(status: number): Response {
  return Response.json(
    { ok: false, error_code: status, description: `bad ${BOT_TOKEN} ${WEBHOOK_SECRET}` },
    { status },
  );
}

function setup(harness: Harness, fetchFn: typeof fetch, env: WorkerEnv = harness.env) {
  return runBotSetup(env, {
    fetchFn,
    now: () => harness.nowMs,
    logSafeEvent: (event) => harness.events.push(event),
  });
}

function statusRows(harness: Harness): Record<string, unknown>[] {
  return harness.rows("SELECT * FROM telegram_bot_setup_status");
}

function expectNoSecrets(harness: Harness): void {
  const recorded = JSON.stringify({ rows: statusRows(harness), events: harness.events });
  expect(recorded).not.toContain(BOT_TOKEN);
  expect(recorded).not.toContain(WEBHOOK_SECRET);
  expect(recorded).not.toContain(HOOK_SECRET);
}

describe("cron bot setup", () => {
  it("verifies the bot, registers the fixed webhook, and records ok", async () => {
    const harness = createHarness({ TELEGRAM_BOT_USERNAME: "Massuppbot" });
    // Telegram reports different casing; the match is case-insensitive.
    const telegram = telegramMock(happyHandlers("massuppBOT"));

    await handleScheduled(harness.env, {
      fetchFn: telegram.fetchFn,
      now: () => harness.nowMs,
      logSafeEvent: (event) => harness.events.push(event),
    });

    expect(telegram.calls.map((call) => call.method)).toEqual([
      "getMe",
      "setWebhook",
      "getWebhookInfo",
    ]);
    expect(telegram.calls[0]?.url).toBe(`https://api.telegram.org/bot${BOT_TOKEN}/getMe`);
    expect(BOT_SETUP_WEBHOOK_URL).toBe(
      "https://mesup-auth-spike-dev.rayyan-mu.workers.dev/telegram/webhook",
    );
    expect(telegram.calls[1]?.body).toEqual({
      url: BOT_SETUP_WEBHOOK_URL,
      secret_token: WEBHOOK_SECRET,
      allowed_updates: ["message"],
    });
    expect(statusRows(harness)).toEqual([
      {
        id: 1,
        ok: 1,
        bot_username: "massuppBOT",
        webhook_url: BOT_SETUP_WEBHOOK_URL,
        error_code: null,
        http_status: null,
        checked_at: START_MS,
      },
    ]);
    expect(harness.events).toEqual(["bot_setup_succeeded"]);
    expectNoSecrets(harness);
  });

  it.each([401, 404])("records token_rejected on getMe %i and stops", async (status) => {
    const harness = createHarness();
    const telegram = telegramMock({ getMe: () => echoingError(status) });

    const outcome = await setup(harness, telegram.fetchFn);

    expect(outcome).toMatchObject({ ok: false, errorCode: "token_rejected", httpStatus: status });
    expect(telegram.calls.map((call) => call.method)).toEqual(["getMe"]);
    expect(statusRows(harness)).toEqual([
      {
        id: 1,
        ok: 0,
        bot_username: null,
        webhook_url: null,
        error_code: "token_rejected",
        http_status: status,
        checked_at: START_MS,
      },
    ]);
    expect(harness.events).toEqual(["bot_setup_failed"]);
    expectNoSecrets(harness);
  });

  it("never touches the webhook of a different bot", async () => {
    const harness = createHarness();
    const telegram = telegramMock(happyHandlers("SomeOtherBot"));

    const outcome = await setup(harness, telegram.fetchFn);

    expect(outcome).toMatchObject({ ok: false, errorCode: "username_mismatch" });
    expect(telegram.calls.map((call) => call.method)).toEqual(["getMe"]);
    expect(statusRows(harness)[0]).toMatchObject({
      ok: 0,
      bot_username: "SomeOtherBot",
      webhook_url: null,
      error_code: "username_mismatch",
      http_status: null,
    });
    expectNoSecrets(harness);
  });

  it("records set_webhook_failed without the provider body", async () => {
    const harness = createHarness();
    const telegram = telegramMock({ ...happyHandlers(), setWebhook: () => echoingError(400) });

    const outcome = await setup(harness, telegram.fetchFn);

    expect(outcome).toMatchObject({ ok: false, errorCode: "set_webhook_failed", httpStatus: 400 });
    expect(telegram.calls.map((call) => call.method)).toEqual(["getMe", "setWebhook"]);
    expect(statusRows(harness)[0]).toMatchObject({
      ok: 0,
      bot_username: "Massuppbot",
      webhook_url: null,
      error_code: "set_webhook_failed",
      http_status: 400,
    });
    expectNoSecrets(harness);
  });

  it("records webhook_url_mismatch and stores no foreign URL", async () => {
    const harness = createHarness();
    const telegram = telegramMock({
      ...happyHandlers(),
      getWebhookInfo: () =>
        Response.json({ ok: true, result: { url: "https://elsewhere.invalid/hook" } }),
    });

    const outcome = await setup(harness, telegram.fetchFn);

    expect(outcome).toMatchObject({ ok: false, errorCode: "webhook_url_mismatch" });
    expect(statusRows(harness)[0]).toMatchObject({
      ok: 0,
      webhook_url: null,
      error_code: "webhook_url_mismatch",
    });
    expect(JSON.stringify(statusRows(harness))).not.toContain("elsewhere.invalid");
    expectNoSecrets(harness);
  });

  it("turns a thrown fetch and a malformed reply into fixed codes", async () => {
    const harness = createHarness();
    const throwing = (async (input: string | URL | Request) => {
      throw new Error(`fetch failed for ${String(input)}`);
    }) as typeof fetch;
    expect(await setup(harness, throwing)).toMatchObject({
      ok: false,
      errorCode: "network_failed",
      httpStatus: null,
    });
    expectNoSecrets(harness);

    const malformed = telegramMock({
      getMe: () => Response.json({ ok: true, result: { id: 42 } }),
    });
    expect(await setup(harness, malformed.fetchFn)).toMatchObject({
      ok: false,
      errorCode: "invalid_response",
      httpStatus: 200,
    });
    expect(malformed.calls.map((call) => call.method)).toEqual(["getMe"]);
    expectNoSecrets(harness);
  });

  it("makes zero network calls and writes nothing when configuration is incomplete", async () => {
    const harness = createHarness();
    let networkCalls = 0;
    const counting = (async () => {
      networkCalls += 1;
      throw new Error("network must not be touched");
    }) as typeof fetch;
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
      { ...harness.env, TELEGRAM_WEBHOOK_SECRET: "   " },
    ];
    for (const env of partials) {
      expect(await setup(harness, counting, env)).toBeNull();
    }
    expect(networkCalls).toBe(0);
    expect(statusRows(harness)).toEqual([]);
    expect(harness.events).toEqual([]);
  });

  it("fails before any Telegram call when the status migration is missing", async () => {
    const harness = createHarness();
    harness.sqlite.exec("DROP TABLE telegram_bot_setup_status");
    const telegram = telegramMock(happyHandlers());

    await expect(setup(harness, telegram.fetchFn)).rejects.toThrow("bot_setup_status_unavailable");
    expect(telegram.calls).toEqual([]);
  });

  it("overwrites the single status row on the next check", async () => {
    const harness = createHarness();
    await setup(harness, telegramMock({ getMe: () => echoingError(401) }).fetchFn);
    harness.nowMs += 60_000;
    await setup(harness, telegramMock(happyHandlers()).fetchFn);

    expect(statusRows(harness)).toEqual([
      {
        id: 1,
        ok: 1,
        bot_username: "Massuppbot",
        webhook_url: BOT_SETUP_WEBHOOK_URL,
        error_code: null,
        http_status: null,
        checked_at: START_MS + 60_000,
      },
    ]);
    expect(harness.events).toEqual(["bot_setup_failed", "bot_setup_succeeded"]);
    expectNoSecrets(harness);
  });

  it("exposes setup through cron only, with no HTTP route", async () => {
    const harness = createHarness();
    expect(typeof worker.scheduled).toBe("function");
    for (const path of ["/bot-setup", "/telegram/setup", "/scheduled", "/admin/bot-setup"]) {
      const response = await handleRequest(
        new Request(`https://w.invalid${path}`, { method: "POST", body: "{}" }),
        harness.env,
        { fetchFn: telegramMock(happyHandlers()).fetchFn },
      );
      expect(response.status).toBe(404);
    }
    expect(statusRows(harness)).toEqual([]);
  });
});

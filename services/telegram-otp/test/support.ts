import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { handleRequest, type RuntimeDependencies, type WorkerEnv } from "../src/index";

/**
 * Test harness: a real SQLite database with the real migrations applied,
 * behind the small D1 surface the Worker uses (prepare/bind/first/run and
 * a transactional batch), plus a recording Telegram fetch mock. No test
 * touches the network, and every secret here is an obvious test value.
 */

export const BOT_TOKEN = "000000:test-bot-token-not-real";
export const WEBHOOK_SECRET = "test-webhook-secret";
const hookKeyBytes = Uint8Array.from({ length: 32 }, (_, index) => index + 1);
export const HOOK_SECRET = `v1,whsec_${btoa(String.fromCharCode(...hookKeyBytes))}`;
export const START_MS = 1_800_000_000_000;

class TestStatement {
  constructor(
    private readonly sqlite: DatabaseSync,
    private readonly sql: string,
    private readonly values: unknown[] = [],
  ) {}

  bind(...values: unknown[]): TestStatement {
    return new TestStatement(this.sqlite, this.sql, values);
  }

  runSync(): { success: true; meta: { changes: number }; results: unknown[] } {
    const info = this.sqlite.prepare(this.sql).run(...this.values);
    return { success: true, meta: { changes: Number(info.changes) }, results: [] };
  }

  async run(): Promise<{ success: true; meta: { changes: number }; results: unknown[] }> {
    return this.runSync();
  }

  async first<T>(): Promise<T | null> {
    const row = this.sqlite.prepare(this.sql).get(...this.values);
    return (row as T | undefined) ?? null;
  }
}

export interface SentMessage {
  url: string;
  chatId: unknown;
  text: string;
  replyMarkup: unknown;
}

export interface Harness {
  sqlite: DatabaseSync;
  db: D1Database;
  env: WorkerEnv;
  events: string[];
  sent: SentMessage[];
  telegramFails: boolean;
  nowMs: number;
  request: (request: Request) => Promise<Response>;
  rows: (sql: string) => Record<string, unknown>[];
}

export function createHarness(envOverrides: Partial<WorkerEnv> = {}): Harness {
  const sqlite = new DatabaseSync(":memory:");
  // Every real migration, in filename order, as D1 would apply them.
  const migrations = new URL("../migrations/", import.meta.url);
  for (const name of readdirSync(migrations)
    .filter((entry) => entry.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(new URL(name, migrations), "utf8"));
  }

  const db = {
    prepare: (sql: string) => new TestStatement(sqlite, sql),
    batch: async (statements: TestStatement[]) => {
      sqlite.exec("BEGIN");
      try {
        const results = statements.map((statement) => statement.runSync());
        sqlite.exec("COMMIT");
        return results;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;

  const harness: Harness = {
    sqlite,
    db,
    env: {
      DB: db,
      TELEGRAM_BOT_TOKEN: BOT_TOKEN,
      SUPABASE_AUTH_HOOK_SECRET: HOOK_SECRET,
      TELEGRAM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      ...envOverrides,
    },
    events: [],
    sent: [],
    telegramFails: false,
    nowMs: START_MS,
    request: (request) => handleRequest(request, harness.env, runtime),
    rows: (sql) => sqlite.prepare(sql).all(),
  };

  const runtime: RuntimeDependencies = {
    now: () => harness.nowMs,
    logSafeEvent: (event) => harness.events.push(event),
    fetchFn: (async (input: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      harness.sent.push({
        url: String(input),
        chatId: body.chat_id,
        text: String(body.text ?? ""),
        replyMarkup: body.reply_markup,
      });
      if (harness.telegramFails) {
        return Response.json({ ok: false, description: "provider detail" }, { status: 502 });
      }
      return Response.json({ ok: true, result: {} });
    }) as typeof fetch,
  };

  return harness;
}

export function linkAttemptRequest(phone: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://worker.mesup.invalid/link-attempts", {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.7", ...headers },
    body: JSON.stringify({ phone }),
  });
}

export async function createAttempt(
  harness: Harness,
  phone: string,
  headers: Record<string, string> = {},
): Promise<{ response: Response; token: string; body: Record<string, unknown> }> {
  const response = await harness.request(linkAttemptRequest(phone, headers));
  const body = (await response.clone().json()) as Record<string, unknown>;
  const token = new URL(String(body.telegram_url)).searchParams.get("start") ?? "";
  return { response, token, body };
}

export function webhookRequest(update: unknown, secret: string | null = WEBHOOK_SECRET): Request {
  return new Request("https://worker.mesup.invalid/telegram/webhook", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(secret === null ? {} : { "x-telegram-bot-api-secret-token": secret }),
    },
    body: JSON.stringify(update),
  });
}

export function startUpdate(userId: number, token: string, chatType = "private"): unknown {
  return {
    update_id: 1,
    message: {
      message_id: 1,
      from: { id: userId, is_bot: false },
      chat: { id: userId, type: chatType },
      text: `/start ${token}`,
    },
  };
}

export function contactUpdate(
  userId: number,
  contact: { phone_number: string; user_id?: number },
): unknown {
  return {
    update_id: 2,
    message: {
      message_id: 2,
      from: { id: userId, is_bot: false },
      chat: { id: userId, type: "private" },
      contact,
    },
  };
}

/** A correctly signed Supabase Send SMS Hook request for the test secret. */
export async function signedHookRequest(
  nowMs: number,
  phone: string,
  otp: string,
): Promise<Request> {
  const timestamp = String(Math.floor(nowMs / 1000));
  const body = JSON.stringify({ user: { id: "test-user", phone }, sms: { otp } });
  const key = await crypto.subtle.importKey(
    "raw",
    hookKeyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signed = new TextEncoder().encode(`msg_test.${timestamp}.${body}`);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", key, signed));
  return new Request("https://worker.mesup.invalid/hooks/supabase/send-sms", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "webhook-id": "msg_test",
      "webhook-timestamp": timestamp,
      "webhook-signature": `v1,${btoa(String.fromCharCode(...digest))}`,
    },
    body,
  });
}

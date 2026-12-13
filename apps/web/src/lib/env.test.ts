import { describe, expect, it } from "vitest";
import { parsePublicEnv } from "./env";

describe("parsePublicEnv", () => {
  it("allows the foundation to run without external services", () => {
    expect(parsePublicEnv({})).toEqual({ supabase: null, telegramBotUsername: null });
  });

  it("rejects half-configured Supabase settings with a clear message", () => {
    expect(() => parsePublicEnv({ VITE_SUPABASE_URL: "https://example.supabase.co" })).toThrow(
      /إعداد Supabase ناقص/,
    );
  });

  it("accepts complete public settings", () => {
    expect(
      parsePublicEnv({
        VITE_SUPABASE_URL: "https://example.supabase.co",
        VITE_SUPABASE_ANON_KEY: "public-anon-key",
        VITE_TELEGRAM_BOT_USERNAME: "mesup_bot",
      }),
    ).toEqual({
      supabase: { url: "https://example.supabase.co", anonKey: "public-anon-key" },
      telegramBotUsername: "mesup_bot",
    });
  });
});

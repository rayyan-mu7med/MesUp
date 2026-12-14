import { describe, expect, it } from "vitest";
import { authConfigured, parsePublicEnv } from "./env";

describe("parsePublicEnv", () => {
  it("allows an unconfigured build to run and say so", () => {
    expect(parsePublicEnv({})).toEqual({
      supabase: null,
      telegramWorkerUrl: null,
      internalTeamLogin: false,
      teamLoginWorkerUrl: null,
    });
    expect(authConfigured(parsePublicEnv({}))).toBe(false);
  });

  it("rejects half-configured Supabase settings with a clear message", () => {
    expect(() => parsePublicEnv({ VITE_SUPABASE_URL: "https://example.supabase.co" })).toThrow(
      /إعداد Supabase ناقص/,
    );
    expect(() => parsePublicEnv({ VITE_SUPABASE_ANON_KEY: "publishable" })).toThrow(
      /إعداد Supabase ناقص/,
    );
  });

  it("accepts complete public settings and trims trailing slashes", () => {
    const env = parsePublicEnv({
      VITE_SUPABASE_URL: "https://example.supabase.co/",
      VITE_SUPABASE_ANON_KEY: "publishable-key",
      VITE_TELEGRAM_WORKER_URL: "https://mesup-auth.example.workers.dev/",
    });
    expect(env).toEqual({
      supabase: { url: "https://example.supabase.co", anonKey: "publishable-key" },
      telegramWorkerUrl: "https://mesup-auth.example.workers.dev",
      internalTeamLogin: false,
      teamLoginWorkerUrl: null,
    });
    expect(authConfigured(env)).toBe(true);
  });

  it("needs the Worker named explicitly; Supabase alone is not configured", () => {
    const env = parsePublicEnv({
      VITE_SUPABASE_URL: "https://example.supabase.co",
      VITE_SUPABASE_ANON_KEY: "publishable-key",
    });
    expect(env.telegramWorkerUrl).toBeNull();
    expect(authConfigured(env)).toBe(false);
  });

  it("refuses plain http, credentials, and query strings in service URLs", () => {
    expect(() => parsePublicEnv({ VITE_TELEGRAM_WORKER_URL: "http://worker.example.dev" })).toThrow(
      /HTTPS/,
    );
    expect(() =>
      parsePublicEnv({ VITE_TELEGRAM_WORKER_URL: "https://user:pass@worker.example.dev" }),
    ).toThrow(/نظيفًا/);
    expect(() =>
      parsePublicEnv({ VITE_TELEGRAM_WORKER_URL: "https://worker.example.dev/?token=x" }),
    ).toThrow(/نظيفًا/);
    expect(() => parsePublicEnv({ VITE_TELEGRAM_WORKER_URL: "not a url" })).toThrow(
      /ليست رابطًا صحيحًا/,
    );
  });

  it("still allows a local development server", () => {
    expect(
      parsePublicEnv({ VITE_TELEGRAM_WORKER_URL: "http://localhost:8787" }).telegramWorkerUrl,
    ).toBe("http://localhost:8787");
  });
});

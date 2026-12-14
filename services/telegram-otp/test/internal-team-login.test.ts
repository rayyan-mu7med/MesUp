import { describe, expect, it, vi } from "vitest";
import { resolveRuntime, type WorkerEnv } from "../src/env";
import {
  handleInternalTeamLogin,
  hashTeamPassword,
  teamLoginConfig,
  type TeamCredential,
  type TeamLoginStore,
} from "../src/internal-team-login";

const ORIGIN = "https://mesup-preview.rayyan-mu.workers.dev";

async function setup(overrides: Partial<TeamCredential> = {}) {
  const credential: TeamCredential = {
    username: "rasha",
    internalEmail: "rasha@team.mesup.internal",
    passwordHash: await hashTeamPassword("correct horse battery"),
    revokedAtMs: null,
    ...overrides,
  };
  const audits: Array<{ outcome: string }> = [];
  let failures = 0;
  const store: TeamLoginStore = {
    findCredential: async (username) => (username === credential.username ? credential : null),
    countRecentFailures: async () => failures,
    recordAudit: async (event) => {
      audits.push(event);
      if (event.outcome === "failure") failures += 1;
    },
  };
  const env: WorkerEnv = {
    INTERNAL_TEAM_LOGIN_ENABLED: "true",
    INTERNAL_TEAM_ALLOWED_ORIGINS: ORIGIN,
    INTERNAL_TEAM_USERNAMES: "rayyan,rasha,salma",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    INTERNAL_TEAM_AUDIT_SECRET: "test-audit-secret",
  };
  const fetchFn = vi.fn(async () =>
    Response.json({ hashed_token: "token-hash-123" }, { status: 200 }),
  ) as unknown as typeof fetch;
  const runtime = resolveRuntime({ fetchFn, now: () => 1_800_000_000_000, logSafeEvent: () => {} });
  const post = (body: unknown, origin = ORIGIN) =>
    handleInternalTeamLogin(
      new Request("https://worker.example/internal/team-login", {
        method: "POST",
        headers: { origin, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
      env,
      store,
      runtime,
    );
  return { env, store, runtime, post, audits, fetchFn };
}

describe("internal team login gates", () => {
  it("is 404 by default and for production origins", async () => {
    expect(teamLoginConfig({})).toBeNull();
    const { env } = await setup();
    expect(
      teamLoginConfig({ ...env, INTERNAL_TEAM_ALLOWED_ORIGINS: "https://mesup.example" }),
    ).toBeNull();
    expect(teamLoginConfig({ ...env, INTERNAL_TEAM_LOGIN_ENABLED: "false" })).toBeNull();
  });

  it("refuses a non-listed origin", async () => {
    const { post } = await setup();
    const response = await post(
      { username: "rasha", password: "correct horse battery" },
      "https://evil.example",
    );
    expect(response.status).toBe(403);
  });
});

describe("internal team login verification", () => {
  it("returns only a token hash on success and audits it", async () => {
    const { post, audits, fetchFn } = await setup();
    const response = await post({ username: "rasha", password: "correct horse battery" });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      token_hash: "token-hash-123",
      type: "magiclink",
    });
    expect(audits.map((a) => a.outcome)).toEqual(["success"]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it("generic 401 for wrong password, unknown user, and revoked", async () => {
    const { post } = await setup();
    for (const body of [
      { username: "rasha", password: "wrong password here" },
      { username: "mallory", password: "correct horse battery" },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: "invalid_credentials" });
    }
    const revoked = await setup({ revokedAtMs: 1 });
    const response = await revoked.post({
      username: "rasha",
      password: "correct horse battery",
    });
    expect(response.status).toBe(401);
    expect(revoked.audits.map((a) => a.outcome)).toEqual(["revoked"]);
  });

  it("rate limits after five failures", async () => {
    const { post } = await setup();
    for (let i = 0; i < 5; i += 1) {
      await post({ username: "rasha", password: "wrong password here" });
    }
    const response = await post({ username: "rasha", password: "correct horse battery" });
    expect(response.status).toBe(429);
  });
});

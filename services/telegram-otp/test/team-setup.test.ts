import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../src/crypto";
import { resolveRuntime, type WorkerEnv } from "../src/env";
import { verifyTeamPassword } from "../src/internal-team-login";
import { handlePreviewTeamRequest } from "../src/preview-team-login";
import {
  handleTeamSetupMint,
  handleTeamSetupRedeem,
  PREVIEW_ORIGIN,
  type TeamSetupStore,
} from "../src/team-setup";

const NOW = 1_800_000_000_000;

function makeStore() {
  const tokens = new Map<
    string,
    { username: string; expiresAtMs: number; usedAtMs: number | null }
  >();
  const credentials = new Map<string, { email: string; hash: string }>();
  const store: TeamSetupStore = {
    invalidateUnusedTokens: async (username, atMs) => {
      for (const token of tokens.values()) {
        if (token.username === username && token.usedAtMs === null) token.usedAtMs = atMs;
      }
    },
    createToken: async (username, tokenHash, expiresAtMs) => {
      tokens.set(tokenHash, { username, expiresAtMs, usedAtMs: null });
    },
    claimToken: async (tokenHash, nowMs) => {
      const token = tokens.get(tokenHash);
      if (!token || token.usedAtMs !== null || token.expiresAtMs <= nowMs) return null;
      token.usedAtMs = nowMs;
      return token.username;
    },
    upsertCredential: async (username, email, hash) => {
      credentials.set(username, { email, hash });
    },
    recordAudit: async () => {},
  };
  return { store, tokens, credentials };
}

function makeEnv(overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    INTERNAL_TEAM_LOGIN_ENABLED: "true",
    INTERNAL_TEAM_ALLOWED_ORIGINS: PREVIEW_ORIGIN,
    INTERNAL_TEAM_USERNAMES: "rayyan,rasha,salma",
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "test-service-key",
    INTERNAL_TEAM_AUDIT_SECRET: "test-audit-secret",
    INTERNAL_TEAM_ADMIN_SECRET: "test-admin-secret",
    ...overrides,
  };
}

const runtime = (now = NOW) =>
  resolveRuntime({
    fetchFn: vi.fn(async () =>
      Response.json({ hashed_token: "token-hash" }, { status: 200 }),
    ) as unknown as typeof fetch,
    now: () => now,
    logSafeEvent: () => {},
  });

function mintRequest(username: string, secret = "test-admin-secret") {
  return new Request("https://worker.example/internal/team-setup/mint", {
    method: "POST",
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
    body: JSON.stringify({ username }),
  });
}

function redeemRequest(token: string, password: string, origin = PREVIEW_ORIGIN) {
  return new Request("https://worker.example/internal/team-setup", {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ token, password }),
  });
}

async function mintToken(store: TeamSetupStore, username = "rasha") {
  const response = await handleTeamSetupMint(mintRequest(username), makeEnv(), store, runtime());
  expect(response.status).toBe(200);
  const payload = (await response.json()) as { setup_url: string };
  const token = payload.setup_url.split("#team-setup=")[1] ?? "";
  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(payload.setup_url.startsWith(`${PREVIEW_ORIGIN}/#team-setup=`)).toBe(true);
  return token;
}

describe("team setup mint", () => {
  it("requires the admin secret and an allowlisted username", async () => {
    const { store } = makeStore();
    expect(
      (await handleTeamSetupMint(mintRequest("rasha", "wrong"), makeEnv(), store, runtime()))
        .status,
    ).toBe(401);
    expect(
      (await handleTeamSetupMint(mintRequest("mallory"), makeEnv(), store, runtime())).status,
    ).toBe(400);
    expect(
      (
        await handleTeamSetupMint(
          mintRequest("rasha"),
          makeEnv({ INTERNAL_TEAM_ADMIN_SECRET: "" }),
          store,
          runtime(),
        )
      ).status,
    ).toBe(404);
  });

  it("stores only the token hash and invalidates earlier links", async () => {
    const { store, tokens } = makeStore();
    const first = await mintToken(store);
    const second = await mintToken(store);
    expect(tokens.has(first)).toBe(false);
    expect(tokens.has(await sha256Hex(second))).toBe(true);
    const redeemFirst = await handleTeamSetupRedeem(
      redeemRequest(first, "a good password"),
      makeEnv(),
      store,
      runtime(),
    );
    expect(redeemFirst.status).toBe(401);
  });
});

describe("team setup redeem", () => {
  it("sets a hashed password once; replay and expiry are refused", async () => {
    const { store, credentials } = makeStore();
    const token = await mintToken(store);
    const ok = await handleTeamSetupRedeem(
      redeemRequest(token, "a good password"),
      makeEnv(),
      store,
      runtime(),
    );
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toEqual({ ok: true, username: "rasha" });
    const credential = credentials.get("rasha");
    expect(credential?.email).toBe("rasha@team.mesup.internal");
    expect(credential?.hash).not.toContain("a good password");
    expect(await verifyTeamPassword("a good password", credential?.hash ?? "")).toBe(true);

    const replay = await handleTeamSetupRedeem(
      redeemRequest(token, "another password"),
      makeEnv(),
      store,
      runtime(),
    );
    expect(replay.status).toBe(401);

    const expiring = await mintToken(store, "salma");
    const expired = await handleTeamSetupRedeem(
      redeemRequest(expiring, "a good password"),
      makeEnv(),
      store,
      runtime(NOW + 25 * 60 * 60 * 1000),
    );
    expect(expired.status).toBe(401);
  });

  it("refuses short passwords, wrong origin, and non-preview config", async () => {
    const { store } = makeStore();
    const token = await mintToken(store);
    expect(
      (await handleTeamSetupRedeem(redeemRequest(token, "short"), makeEnv(), store, runtime()))
        .status,
    ).toBe(401);
    expect(
      (
        await handleTeamSetupRedeem(
          redeemRequest(token, "a good password", "https://evil.example"),
          makeEnv(),
          store,
          runtime(),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handleTeamSetupRedeem(
          redeemRequest(token, "a good password"),
          makeEnv({ INTERNAL_TEAM_ALLOWED_ORIGINS: "https://mesup-dev.rayyan-mu.workers.dev" }),
          store,
          runtime(),
        )
      ).status,
    ).toBe(404);
  });
});

describe("separate preview Worker entrypoint", () => {
  it("health answers, everything else is 404 until fully configured", async () => {
    const health = await handlePreviewTeamRequest(
      new Request("https://worker.example/health"),
      {},
      { now: () => NOW },
    );
    expect(health.status).toBe(200);
    for (const path of ["/internal/team-login", "/internal/team-setup", "/link-attempts", "/"]) {
      const response = await handlePreviewTeamRequest(
        new Request(`https://worker.example${path}`, { method: "POST" }),
        makeEnv(),
        { now: () => NOW },
      );
      expect(response.status).toBe(404);
    }
  });
});

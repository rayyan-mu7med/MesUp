import { describe, expect, it, vi } from "vitest";
import { AUTH_MESSAGES, createAuthGateway, type SupabaseAuthLike } from "./auth-gateway";

const PHONE = "+201000000000";
const WORKER = "https://mesup-auth.example.workers.dev";

function fakeAuth(overrides: Partial<SupabaseAuthLike> = {}): SupabaseAuthLike {
  return {
    getSession: async () => ({ data: { session: null }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    signInWithOtp: async () => ({ error: null }),
    verifyOtp: async () => ({ data: { user: { id: "user-1234-5678" } }, error: null }),
    refreshSession: async () => ({
      data: { session: { user: { id: "user-1234-5678" } } },
      error: null,
    }),
    signOut: async () => ({ error: null }),
    ...overrides,
  };
}

function gatewayWith(fetchFn: typeof fetch, auth = fakeAuth()) {
  return createAuthGateway({ auth, telegramWorkerUrl: WORKER, fetchFn });
}

describe("createLinkAttempt", () => {
  it("posts E.164 to the Worker contract and returns the bot link", async () => {
    const fetchFn = vi.fn(async () =>
      Response.json(
        {
          telegram_url: "https://t.me/Massuppbot?start=fabricated-token",
          expires_at: "2026-12-13T12:10:00.000Z",
        },
        { status: 201 },
      ),
    );
    const attempt = await gatewayWith(fetchFn as typeof fetch).createLinkAttempt(PHONE);

    expect(attempt).toEqual({
      telegramUrl: "https://t.me/Massuppbot?start=fabricated-token",
      expiresAt: "2026-12-13T12:10:00.000Z",
    });
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`${WORKER}/link-attempts`);
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ phone: PHONE });
  });

  it("names the rate limit, and keeps every other failure generic", async () => {
    const limited = gatewayWith((async () =>
      Response.json({ error: "rate_limited" }, { status: 429 })) as typeof fetch);
    await expect(limited.createLinkAttempt(PHONE)).rejects.toThrow(AUTH_MESSAGES.linkRateLimited);

    const forbidden = gatewayWith((async () =>
      Response.json({ error: "forbidden_origin" }, { status: 403 })) as typeof fetch);
    await expect(forbidden.createLinkAttempt(PHONE)).rejects.toThrow(AUTH_MESSAGES.linkUnavailable);

    const offline = gatewayWith((async () => {
      throw new Error("network down with detail");
    }) as typeof fetch);
    await expect(offline.createLinkAttempt(PHONE)).rejects.toThrow(AUTH_MESSAGES.linkUnavailable);
  });

  it("refuses a bot link that is not https t.me", async () => {
    const spoofed = gatewayWith((async () =>
      Response.json(
        { telegram_url: "https://t.me.example.com/bot", expires_at: "2026-12-13T12:10:00Z" },
        { status: 201 },
      )) as typeof fetch);
    await expect(spoofed.createLinkAttempt(PHONE)).rejects.toThrow(AUTH_MESSAGES.linkUnavailable);
  });
});

describe("Supabase phone code and session", () => {
  it("requests the code directly from Supabase, first or returning alike", async () => {
    const signInWithOtp = vi.fn(async () => ({ error: null }));
    const gateway = gatewayWith(vi.fn() as typeof fetch, fakeAuth({ signInWithOtp }));

    await gateway.requestOtp(PHONE);

    expect(signInWithOtp).toHaveBeenCalledWith({
      phone: PHONE,
      options: { shouldCreateUser: true },
    });
  });

  it("never lets a provider reason reach the screen", async () => {
    for (const providerError of [
      { status: 422, code: "signup_disabled", message: "Signups not allowed" },
      { status: 400, code: "user_not_found", message: "User not found" },
      { status: 500, message: "hook failed for +201000000000" },
    ]) {
      const gateway = gatewayWith(
        vi.fn() as typeof fetch,
        fakeAuth({ signInWithOtp: async () => ({ error: providerError }) }),
      );
      await expect(gateway.requestOtp(PHONE)).rejects.toThrow(AUTH_MESSAGES.otpRejected);
    }

    const limited = gatewayWith(
      vi.fn() as typeof fetch,
      fakeAuth({
        signInWithOtp: async () => ({ error: { status: 429, code: "over_sms_send_rate_limit" } }),
      }),
    );
    await expect(limited.requestOtp(PHONE)).rejects.toThrow(AUTH_MESSAGES.otpRateLimited);
  });

  it("verifies the sms code and returns only the user id", async () => {
    const verifyOtp = vi.fn(async () => ({
      data: { user: { id: "user-1234-5678" } },
      error: null,
    }));
    const gateway = gatewayWith(vi.fn() as typeof fetch, fakeAuth({ verifyOtp }));

    await expect(gateway.verifyOtp(PHONE, "123456")).resolves.toBe("user-1234-5678");
    expect(verifyOtp).toHaveBeenCalledWith({ phone: PHONE, token: "123456", type: "sms" });

    const wrong = gatewayWith(
      vi.fn() as typeof fetch,
      fakeAuth({
        verifyOtp: async () => ({
          data: { user: null },
          error: { status: 403, code: "otp_expired", message: "Token has expired" },
        }),
      }),
    );
    await expect(wrong.verifyOtp(PHONE, "000000")).rejects.toThrow(AUTH_MESSAGES.codeRejected);
  });

  it("refreshes and signs out by scope", async () => {
    const signOut = vi.fn(async () => ({ error: null }));
    const gateway = gatewayWith(vi.fn() as typeof fetch, fakeAuth({ signOut }));

    await expect(gateway.refreshSession()).resolves.toMatchObject({
      status: "refreshed",
      session: { userId: "user-1234-5678" },
    });
    await gateway.signOut("local");
    await gateway.signOut("global");
    expect(signOut.mock.calls).toEqual([[{ scope: "local" }], [{ scope: "global" }]]);
  });

  it("reads the stored session as signed-in, signed-out, or unavailable", async () => {
    const signedIn = gatewayWith(
      vi.fn() as typeof fetch,
      fakeAuth({
        getSession: async () => ({
          data: { session: { user: { id: "user-1234-5678" }, expires_at: 1_900_000_000 } },
          error: null,
        }),
      }),
    );
    await expect(signedIn.currentSession()).resolves.toEqual({
      status: "signed-in",
      session: { userId: "user-1234-5678", expiresAtMs: 1_900_000_000_000 },
    });
    await expect(gatewayWith(vi.fn() as typeof fetch).currentSession()).resolves.toEqual({
      status: "signed-out",
    });
    const troubled = gatewayWith(
      vi.fn() as typeof fetch,
      fakeAuth({
        getSession: async () => ({
          data: { session: null },
          error: { name: "AuthRetryableFetchError", status: 503 },
        }),
      }),
    );
    await expect(troubled.currentSession()).resolves.toEqual({ status: "unavailable" });
  });
});

describe("session refresh classification", () => {
  const NOW = 1_800_000_000_000;
  const soon = Math.floor(NOW / 1000) + 120; // inside the refresh lead
  const fresh = Math.floor(NOW / 1000) + 3600;

  function gateway(auth: Partial<SupabaseAuthLike>, extra = {}) {
    return createAuthGateway({
      auth: fakeAuth(auth),
      telegramWorkerUrl: WORKER,
      fetchFn: vi.fn() as typeof fetch,
      withCrossTabLock: (run) => run(),
      now: () => NOW,
      ...extra,
    });
  }

  it("treats network, 5xx, and rate-limit failures as transient, never expiry", async () => {
    for (const error of [
      { name: "AuthRetryableFetchError", status: 503 },
      { status: 500, code: "unexpected_failure" },
      { status: 429, code: "over_request_rate_limit" },
      { status: 0 },
    ]) {
      const g = gateway({
        getSession: async () => ({
          data: { session: { user: { id: "u1" }, expires_at: soon } },
          error: null,
        }),
        refreshSession: async () => ({ data: { session: null }, error }),
      });
      await expect(g.refreshSession()).resolves.toEqual({ status: "transient" });
    }
    const offline = gateway({
      getSession: async () => ({
        data: { session: { user: { id: "u1" }, expires_at: soon } },
        error: null,
      }),
      refreshSession: async () => {
        throw new TypeError("fetch failed");
      },
    });
    await expect(offline.refreshSession()).resolves.toEqual({ status: "transient" });
  });

  it("reports confirmed expiry only after a re-read finds no live session", async () => {
    let reads = 0;
    const g = gateway({
      getSession: async () => {
        reads += 1;
        return reads === 1
          ? { data: { session: { user: { id: "u1" }, expires_at: soon } }, error: null }
          : { data: { session: null }, error: null };
      },
      refreshSession: async () => ({
        data: { session: null },
        error: { status: 400, code: "refresh_token_not_found" },
      }),
    });
    await expect(g.refreshSession()).resolves.toEqual({ status: "expired" });
    expect(reads).toBe(2);
  });

  it("adopts the other tab's rotated session instead of expiring on already-used", async () => {
    let reads = 0;
    const g = gateway({
      getSession: async () => {
        reads += 1;
        return {
          data: {
            session: { user: { id: "u1" }, expires_at: reads === 1 ? soon : fresh },
          },
          error: null,
        };
      },
      refreshSession: async () => ({
        data: { session: null },
        error: { status: 400, code: "refresh_token_already_used" },
      }),
    });
    await expect(g.refreshSession()).resolves.toMatchObject({
      status: "refreshed",
      session: { userId: "u1", expiresAtMs: fresh * 1000 },
    });
  });

  it("keeps a still-valid access token as expiring when the refresh token is dead", async () => {
    const g = gateway({
      getSession: async () => ({
        data: { session: { user: { id: "u1" }, expires_at: soon } },
        error: null,
      }),
      refreshSession: async () => ({
        data: { session: null },
        error: { status: 400, code: "refresh_token_not_found" },
      }),
    });
    await expect(g.refreshSession()).resolves.toMatchObject({
      status: "expiring",
      session: { userId: "u1", expiresAtMs: soon * 1000 },
    });
  });

  it("single-flights concurrent refreshes in this tab", async () => {
    let release: () => void = () => {};
    const refreshSession = vi.fn(
      () =>
        new Promise<{ data: { session: { user: { id: string } } }; error: null }>((resolve) => {
          release = () => resolve({ data: { session: { user: { id: "u1" } } }, error: null });
        }),
    );
    const g = gateway({
      getSession: async () => ({
        data: { session: { user: { id: "u1" }, expires_at: soon } },
        error: null,
      }),
      refreshSession,
    });
    const first = g.refreshSession();
    const second = g.refreshSession();
    await vi.waitFor(() => expect(refreshSession).toHaveBeenCalledTimes(1));
    release();
    await expect(first).resolves.toMatchObject({ status: "refreshed" });
    await expect(second).resolves.toMatchObject({ status: "refreshed" });
    expect(refreshSession).toHaveBeenCalledTimes(1);
  });

  it("serializes across tabs: the second tab adopts instead of refreshing again", async () => {
    // One shared stored session and one shared lock, as two tabs see them.
    let storedExpiry = soon;
    let tail: Promise<unknown> = Promise.resolve();
    const lock = <T>(run: () => Promise<T>): Promise<T> => {
      const result = tail.then(run, run);
      tail = result.catch(() => {});
      return result;
    };
    const refreshSession = vi.fn(async () => {
      storedExpiry = fresh; // rotation lands in shared storage
      return {
        data: { session: { user: { id: "u1" }, expires_at: fresh } },
        error: null,
      };
    });
    const sharedAuth = fakeAuth({
      getSession: async () => ({
        data: { session: { user: { id: "u1" }, expires_at: storedExpiry } },
        error: null,
      }),
      refreshSession,
    });
    const tabA = createAuthGateway({
      auth: sharedAuth,
      telegramWorkerUrl: WORKER,
      withCrossTabLock: lock,
      now: () => NOW,
    });
    const tabB = createAuthGateway({
      auth: sharedAuth,
      telegramWorkerUrl: WORKER,
      withCrossTabLock: lock,
      now: () => NOW,
    });
    const [a, b] = await Promise.all([tabA.refreshSession(), tabB.refreshSession()]);
    expect(a).toMatchObject({ status: "refreshed" });
    expect(b).toMatchObject({ status: "refreshed", session: { expiresAtMs: fresh * 1000 } });
    expect(refreshSession).toHaveBeenCalledTimes(1);
  });

  it("passes the event and expiry through onSessionChange", async () => {
    const captured: { listener: ((event: string, session: unknown) => void) | null } = {
      listener: null,
    };
    const g = gateway({
      onAuthStateChange: (cb) => {
        captured.listener = cb as typeof captured.listener;
        return { data: { subscription: { unsubscribe: () => {} } } };
      },
    });
    const seen: unknown[] = [];
    g.onSessionChange((event, session) => seen.push([event, session]));
    captured.listener?.("TOKEN_REFRESHED", { user: { id: "u1" }, expires_at: fresh });
    captured.listener?.("SIGNED_OUT", null);
    expect(seen).toEqual([
      ["TOKEN_REFRESHED", { userId: "u1", expiresAtMs: fresh * 1000 }],
      ["SIGNED_OUT", null],
    ]);
  });
});

import { createMesUpSupabaseClient } from "../../lib/supabase-client";
import {
  type RefreshOutcome,
  SESSION_REFRESH_LEAD_MS,
  type SessionSnapshot,
} from "./session-keeper";

export type { RefreshOutcome, SessionSnapshot } from "./session-keeper";

/**
 * The account flow's only door to the network.
 *
 * Two services, with the split the architecture fixed:
 * - The Telegram OTP Worker creates link attempts. That is the single
 *   Worker call the web app makes, and its contract is documented in
 *   services/telegram-otp/README.md.
 * - Supabase owns the phone code and the session, reached directly through
 *   the official @supabase/supabase-js client, so codes, refresh, and
 *   sign-out stay native and never pass through the Worker.
 *
 * Nothing above this file sees a token. Sessions are reduced to the user id
 * on the way out, provider errors are reduced to fixed Arabic messages that
 * never say whether an account or a link exists, and no phone number, code,
 * or link token is logged anywhere.
 */

export interface LinkAttempt {
  telegramUrl: string;
  /** ISO timestamp from the Worker; the attempt lives ten minutes. */
  expiresAt: string;
}

export type SignOutScope = "local" | "global";

/** What a stored-session read found, without conflating trouble with absence. */
export type CurrentSession =
  | { status: "signed-in"; session: SessionSnapshot }
  | { status: "signed-out" }
  /** Could not tell (network / 5xx): never treat this as signed out. */
  | { status: "unavailable" };

export type SessionEvent =
  | "INITIAL_SESSION"
  | "SIGNED_IN"
  | "SIGNED_OUT"
  | "TOKEN_REFRESHED"
  | "USER_UPDATED"
  | "PASSWORD_RECOVERY"
  | (string & {});

export interface AuthGateway {
  /** The stored session, signed-out, or honestly unavailable. */
  currentSession(): Promise<CurrentSession>;
  /**
   * Observe session changes, including from other tabs (the library syncs
   * them over BroadcastChannel). Returns the unsubscribe function.
   */
  onSessionChange(
    listener: (event: SessionEvent, session: SessionSnapshot | null) => void,
  ): () => void;
  createLinkAttempt(phoneE164: string): Promise<LinkAttempt>;
  requestOtp(phoneE164: string): Promise<void>;
  /** Verify a code at Supabase; resolves to the signed-in user id. */
  verifyOtp(phoneE164: string, code: string): Promise<string>;
  /**
   * Internal team login (preview/dev builds only). The Worker verifies
   * the credential server-side and returns a one-time Supabase token hash;
   * the session is then issued by Supabase itself. Never enabled in prod.
   */
  teamLogin(username: string, password: string): Promise<string>;
  /**
   * Redeem a one-time setup link and choose a team password (preview
   * only). The token travels in the POST body, never in a URL the
   * server sees; the password is hashed server-side only.
   */
  teamSetup(token: string, password: string): Promise<string>;
  /**
   * One refresh attempt, classified. Transient trouble is reported as
   * transient, never as expiry; expiry is only reported after a re-read
   * confirms no live session is stored (another tab may have rotated).
   * Concurrent calls in this tab share one attempt, and attempts are
   * serialized across tabs with Web Locks where available.
   */
  refreshSession(): Promise<RefreshOutcome>;
  signOut(scope: SignOutScope): Promise<void>;
}

/** A failure whose message is already safe to show a person. */
export class AuthFlowError extends Error {}

/**
 * Fixed Arabic copy for every failure. Provider text never reaches the
 * screen: it can name the reason a number was refused, and "signups are
 * closed" versus "no such user" versus "not linked" is exactly the account
 * existence signal this flow must not give.
 */
export const AUTH_MESSAGES = {
  linkRateLimited:
    "محاولات الربط كتير في وقت قصير. الحد 3 محاولات لنفس الرقم في 15 دقيقة، فاستنى شوية وحاول تاني.",
  linkRejected: "ما قدرناش نبدأ الربط من الرقم ده. اتأكد من كود الدولة والرقم وحاول تاني.",
  linkUnavailable: "خدمة الربط مش متاحة دلوقتي. استنى دقيقة وحاول تاني.",
  otpRateLimited: "طلبات الكود كتير في وقت قصير. استنى دقيقة على الأقل قبل ما تطلب كودًا جديدًا.",
  otpRejected:
    "ما قدرناش نطلب كود الدخول دلوقتي. اتأكد إنك شاركت رقم هاتفك في بوت Telegram بنفس الرقم، واستنى شوية وحاول تاني.",
  codeRejected:
    "الكود ده ما نفعش: ممكن يكون غلط أو انتهى أو اتستخدم قبل كده. راجعه من رسالة البوت، أو اطلب كودًا جديدًا بعد ما وقت الانتظار يخلص.",
  sessionUnavailable: "ما قدرناش نوصل لخدمة الحسابات دلوقتي. استنى دقيقة وحاول تاني.",
  signOutFailed: "ما قدرناش نكمّل تسجيل الخروج. اتأكد من الاتصال وحاول تاني.",
  teamLoginRejected: "بيانات دخول الفريق دي ما نفعتش. راجع اسم المستخدم وكلمة السر وحاول تاني.",
  teamSetupRejected: "رابط إعداد كلمة السر ده ما نفعش، ممكن يكون انتهى أو اتستخدم. اطلب رابط جديد.",
  teamLoginRateLimited: "محاولات دخول الفريق كتير في وقت قصير. استنى شوية وحاول تاني.",
  /** Confirmed expiry only; never shown for a transient refresh failure. */
  sessionExpired: "انتهت جلستك، سجل دخول تاني",
  /** Calm background-retry notice; chat and drafts stay untouched. */
  sessionRetrying: "الاتصال مش ثابت ولسه بنحاول نجدّد جلستك في الخلفية. محادثاتك ومسوداتك زي ما هي.",
} as const;

/** The small slice of Supabase Auth this flow uses, for testable fakes. */
/** The slice of a Supabase session this flow reads; tokens never leave it. */
export interface SupabaseSessionLike {
  user: { id: string };
  /** Access-token expiry, epoch seconds. */
  expires_at?: number | null;
}

export interface SupabaseAuthLike {
  getSession(): Promise<{ data: { session: SupabaseSessionLike | null }; error: unknown }>;
  onAuthStateChange(listener: (event: string, session: SupabaseSessionLike | null) => void): {
    data: { subscription: { unsubscribe(): void } };
  };
  signInWithOtp(credentials: {
    phone: string;
    options: { shouldCreateUser: boolean };
  }): Promise<{ error: unknown }>;
  verifyOtp(
    params:
      | { phone: string; token: string; type: "sms" }
      | { token_hash: string; type: "magiclink" },
  ): Promise<{ data: { user: { id: string } | null }; error: unknown }>;
  refreshSession(): Promise<{
    data: { session: SupabaseSessionLike | null };
    error: unknown;
  }>;
  signOut(options: { scope: SignOutScope }): Promise<{ error: unknown }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** Rate limiting is the one provider fact safe and useful to name. */
function isRateLimited(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.status === 429) return true;
  return typeof error.code === "string" && error.code.includes("rate_limit");
}

function snapshot(session: SupabaseSessionLike): SessionSnapshot {
  return {
    userId: session.user.id,
    expiresAtMs: typeof session.expires_at === "number" ? session.expires_at * 1000 : null,
  };
}

/**
 * Refresh-token codes that mean the token itself is dead, as opposed to
 * the network or the server being briefly unavailable. Anything not
 * positively identified as dead is treated as transient: the cost of
 * retrying a dead token a few bounded times is tiny next to the cost of
 * signing a person out over a hiccup.
 */
const DEAD_REFRESH_CODES = new Set([
  "refresh_token_not_found",
  "refresh_token_already_used",
  "invalid_grant",
  "session_not_found",
  "session_expired",
]);

export function isDefinitiveRefreshFailure(error: unknown): boolean {
  if (!isRecord(error)) return false;
  if (error.name === "AuthSessionMissingError") return true;
  if (typeof error.code === "string" && DEAD_REFRESH_CODES.has(error.code)) return true;
  // A plain 400/401 from the token endpoint with no retryable marker is a
  // rejected grant. 403/404/422 and everything else stay transient unless
  // the code above names them: they can come from proxies and config
  // trouble that a retry (or a fix) outlives.
  return error.status === 400 || error.status === 401;
}

export function isTransientRefreshFailure(error: unknown): boolean {
  if (!isRecord(error)) return true; // thrown fetch TypeError and friends
  if (error.name === "AuthRetryableFetchError") return true;
  if (error.name === "AuthRefreshDiscardedError") return true; // another tab won
  if (isRateLimited(error)) return true;
  const status = error.status;
  if (typeof status !== "number") return true;
  return status === 0 || status === 408 || status === 425 || status >= 500;
}

/**
 * Order matters: an explicitly dead code wins, then explicit retryable
 * markers (a retryable fetch error can carry odd statuses), then the
 * plain rejected-grant statuses. Everything else is transient.
 */
export function classifyRefreshFailure(error: unknown): "dead" | "transient" {
  if (isRecord(error)) {
    if (error.name === "AuthSessionMissingError") return "dead";
    if (typeof error.code === "string" && DEAD_REFRESH_CODES.has(error.code)) return "dead";
  }
  if (isTransientRefreshFailure(error)) return "transient";
  return isDefinitiveRefreshFailure(error) ? "dead" : "transient";
}

/**
 * POST {worker}/link-attempts {"phone": "+20..."}
 *   201 {"telegram_url": "https://t.me/...?start=...", "expires_at": "..."}
 *   400 invalid, 403 origin not listed, 429 rate limited, 503 unavailable
 *
 * The Worker answers identically whether or not the number has an account
 * or a link, and this client keeps it that way. The returned link is only
 * trusted when it is an https t.me URL, so a misconfigured or spoofed
 * service cannot send people somewhere else with a MesUp button.
 */
async function createLinkAttempt(
  workerUrl: string,
  phoneE164: string,
  fetchFn: typeof fetch,
): Promise<LinkAttempt> {
  let response: Response;
  try {
    response = await fetchFn(`${workerUrl}/link-attempts`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ phone: phoneE164 }),
    });
  } catch {
    throw new AuthFlowError(AUTH_MESSAGES.linkUnavailable);
  }

  if (response.status === 429) throw new AuthFlowError(AUTH_MESSAGES.linkRateLimited);
  if (response.status === 400) throw new AuthFlowError(AUTH_MESSAGES.linkRejected);
  if (response.status !== 201) throw new AuthFlowError(AUTH_MESSAGES.linkUnavailable);

  const payload: unknown = await response.json().catch(() => null);
  if (!isRecord(payload)) throw new AuthFlowError(AUTH_MESSAGES.linkUnavailable);
  const telegramUrl = payload.telegram_url;
  const expiresAt = payload.expires_at;
  if (typeof telegramUrl !== "string" || typeof expiresAt !== "string") {
    throw new AuthFlowError(AUTH_MESSAGES.linkUnavailable);
  }
  let parsed: URL;
  try {
    parsed = new URL(telegramUrl);
  } catch {
    throw new AuthFlowError(AUTH_MESSAGES.linkUnavailable);
  }
  if (parsed.protocol !== "https:" || parsed.hostname !== "t.me") {
    throw new AuthFlowError(AUTH_MESSAGES.linkUnavailable);
  }
  return { telegramUrl, expiresAt };
}

export interface AuthGatewayDependencies {
  auth: SupabaseAuthLike;
  telegramWorkerUrl: string;
  /** Separate preview team-login Worker; falls back to the Telegram Worker. */
  teamLoginWorkerUrl?: string | undefined;
  fetchFn?: typeof fetch;
  /**
   * Serialize a refresh across tabs. Defaults to the Web Locks API;
   * injected in tests. Where Web Locks is unavailable the refresh simply
   * runs: supabase-js single-flights inside the tab and the Auth server
   * resolves a cross-tab rotation race by returning the rotated token.
   */
  withCrossTabLock?: <T>(run: () => Promise<T>) => Promise<T>;
  now?: () => number;
}

const REFRESH_LOCK_NAME = "mesup-session-refresh";

function defaultCrossTabLock<T>(run: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (!locks) return run();
  return locks.request(REFRESH_LOCK_NAME, run) as Promise<T>;
}

export function createAuthGateway({
  auth,
  telegramWorkerUrl,
  teamLoginWorkerUrl,
  fetchFn,
  withCrossTabLock = defaultCrossTabLock,
  now = () => Date.now(),
}: AuthGatewayDependencies): AuthGateway {
  // Wrapped, never the bare global, so the receiver is always right.
  const doFetch = fetchFn ?? ((input, init) => fetch(input, init));

  const readStoredSession = async (): Promise<CurrentSession> => {
    try {
      const { data, error } = await auth.getSession();
      if (data.session) return { status: "signed-in", session: snapshot(data.session) };
      if (error) {
        return classifyRefreshFailure(error) === "dead"
          ? { status: "signed-out" }
          : { status: "unavailable" };
      }
      return { status: "signed-out" };
    } catch (error) {
      return classifyRefreshFailure(error) === "dead"
        ? { status: "signed-out" }
        : { status: "unavailable" };
    }
  };

  /**
   * One refresh attempt. Runs under the cross-tab lock, and re-reads the
   * stored session first: if another tab already rotated while this tab
   * waited for the lock, its fresh session is adopted instead of burning
   * another rotation (or racing the same parent token).
   */
  const attemptRefresh = async (): Promise<RefreshOutcome> => {
    const stored = await readStoredSession();
    if (
      stored.status === "signed-in" &&
      stored.session.expiresAtMs !== null &&
      stored.session.expiresAtMs - SESSION_REFRESH_LEAD_MS > now()
    ) {
      return { status: "refreshed", session: stored.session };
    }
    let result: Awaited<ReturnType<SupabaseAuthLike["refreshSession"]>>;
    try {
      result = await auth.refreshSession();
    } catch (error) {
      if (classifyRefreshFailure(error) === "transient") return { status: "transient" };
      return confirmDead();
    }
    if (!result.error && result.data.session) {
      return { status: "refreshed", session: snapshot(result.data.session) };
    }
    if (result.error && classifyRefreshFailure(result.error) === "transient") {
      return { status: "transient" };
    }
    return confirmDead();
  };

  /**
   * A dead-token answer is not yet proof the person is signed out: the
   * other tab may have rotated successfully and stored a fresh session
   * (the classic refresh_token_already_used race), or the access token
   * may still be valid for a while. Re-read before declaring expiry.
   */
  const confirmDead = async (): Promise<RefreshOutcome> => {
    const stored = await readStoredSession();
    if (stored.status === "signed-in") {
      const { expiresAtMs } = stored.session;
      if (expiresAtMs !== null && expiresAtMs - SESSION_REFRESH_LEAD_MS > now()) {
        // Another tab's rotation landed: adopt it, fully alive.
        return { status: "refreshed", session: stored.session };
      }
      if (expiresAtMs !== null && expiresAtMs > now()) {
        // Refresh token dead but access token still valid: the keeper
        // ends the session at the real expiry, not a moment sooner.
        return { status: "expiring", session: stored.session };
      }
      if (expiresAtMs === null) return { status: "expiring", session: stored.session };
    }
    if (stored.status === "unavailable") return { status: "transient" };
    return { status: "expired" };
  };

  let refreshInFlight: Promise<RefreshOutcome> | null = null;

  return {
    currentSession: readStoredSession,

    onSessionChange(listener) {
      const { data } = auth.onAuthStateChange((event, session) => {
        listener(event, session ? snapshot(session) : null);
      });
      return () => data.subscription.unsubscribe();
    },

    createLinkAttempt(phoneE164) {
      return createLinkAttempt(telegramWorkerUrl, phoneE164, doFetch);
    },

    async requestOtp(phoneE164) {
      let error: unknown;
      try {
        // shouldCreateUser stays true: first sign-in and returning sign-in
        // are the same phone code, and who may register is decided by the
        // Supabase project settings, not by a button in the browser.
        ({ error } = await auth.signInWithOtp({
          phone: phoneE164,
          options: { shouldCreateUser: true },
        }));
      } catch {
        throw new AuthFlowError(AUTH_MESSAGES.sessionUnavailable);
      }
      if (error) {
        throw new AuthFlowError(
          isRateLimited(error) ? AUTH_MESSAGES.otpRateLimited : AUTH_MESSAGES.otpRejected,
        );
      }
    },

    async verifyOtp(phoneE164, code) {
      let result: Awaited<ReturnType<SupabaseAuthLike["verifyOtp"]>>;
      try {
        result = await auth.verifyOtp({ phone: phoneE164, token: code, type: "sms" });
      } catch {
        throw new AuthFlowError(AUTH_MESSAGES.sessionUnavailable);
      }
      if (result.error) {
        throw new AuthFlowError(
          isRateLimited(result.error) ? AUTH_MESSAGES.otpRateLimited : AUTH_MESSAGES.codeRejected,
        );
      }
      if (!result.data.user) throw new AuthFlowError(AUTH_MESSAGES.codeRejected);
      return result.data.user.id;
    },

    async teamLogin(username, password) {
      let response: Response;
      try {
        response = await doFetch(`${teamLoginWorkerUrl ?? telegramWorkerUrl}/internal/team-login`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ username, password }),
        });
      } catch {
        throw new AuthFlowError(AUTH_MESSAGES.sessionUnavailable);
      }
      if (response.status === 429) throw new AuthFlowError(AUTH_MESSAGES.teamLoginRateLimited);
      if (response.status !== 200) throw new AuthFlowError(AUTH_MESSAGES.teamLoginRejected);
      const payload: unknown = await response.json().catch(() => null);
      const tokenHash =
        isRecord(payload) && typeof payload.token_hash === "string" ? payload.token_hash : null;
      if (!tokenHash) throw new AuthFlowError(AUTH_MESSAGES.sessionUnavailable);
      let result: Awaited<ReturnType<SupabaseAuthLike["verifyOtp"]>>;
      try {
        result = await auth.verifyOtp({ token_hash: tokenHash, type: "magiclink" });
      } catch {
        throw new AuthFlowError(AUTH_MESSAGES.sessionUnavailable);
      }
      if (result.error || !result.data.user) {
        throw new AuthFlowError(AUTH_MESSAGES.teamLoginRejected);
      }
      return result.data.user.id;
    },

    async teamSetup(token, password) {
      let response: Response;
      try {
        response = await doFetch(`${teamLoginWorkerUrl ?? telegramWorkerUrl}/internal/team-setup`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token, password }),
        });
      } catch {
        throw new AuthFlowError(AUTH_MESSAGES.sessionUnavailable);
      }
      if (response.status !== 200) throw new AuthFlowError(AUTH_MESSAGES.teamSetupRejected);
      const payload: unknown = await response.json().catch(() => null);
      const username =
        isRecord(payload) && typeof payload.username === "string" ? payload.username : "";
      return username;
    },

    refreshSession() {
      // Single-flight in this tab; the cross-tab lock inside serializes
      // against other tabs' proactive refreshes.
      refreshInFlight ??= withCrossTabLock(attemptRefresh)
        .catch((): RefreshOutcome => ({ status: "transient" }))
        .finally(() => {
          refreshInFlight = null;
        });
      return refreshInFlight;
    },

    async signOut(scope) {
      let error: unknown;
      try {
        ({ error } = await auth.signOut({ scope }));
      } catch {
        throw new AuthFlowError(AUTH_MESSAGES.signOutFailed);
      }
      if (error) throw new AuthFlowError(AUTH_MESSAGES.signOutFailed);
    },
  };
}

/**
 * The real gateway: the official Supabase client with the project's public
 * URL and publishable key, plus the named Telegram Worker. The publishable
 * key is not a secret and row-level security is the boundary; no service
 * key, bot token, or server secret exists in the web app. The app itself
 * builds the client once and shares it with messaging instead of calling
 * this, so a tab never holds two sessions or Realtime connections.
 */
export function createSupabaseAuthGateway(config: {
  supabase: { url: string; anonKey: string };
  telegramWorkerUrl: string;
}): AuthGateway {
  const client = createMesUpSupabaseClient(config.supabase);
  return createAuthGateway({
    auth: client.auth,
    telegramWorkerUrl: config.telegramWorkerUrl,
  });
}

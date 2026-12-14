/**
 * Keeps a signed-in session alive in the background, separable from the
 * screens and from Realtime: it only knows a refresh function and three
 * callbacks.
 *
 * Why this exists on top of supabase-js auto-refresh: the library ticks
 * every 30s and refreshes inside a 90s margin before access-token expiry,
 * which leaves almost no room to retry a transient failure before the
 * token actually dies, and it gives the app no signal to show a calm
 * "still trying" state. The keeper refreshes five minutes early, retries
 * transient failures with bounded backoff, and only reports expiry when
 * the gateway has confirmed the refresh token is definitively dead.
 * Transient trouble never clears chat state or drafts: the screen stays
 * exactly as it was, with a notice, until a refresh succeeds or expiry
 * is confirmed.
 */

export interface SessionSnapshot {
  userId: string;
  /** Access-token expiry, epoch ms; null when the provider did not say. */
  expiresAtMs: number | null;
}

/**
 * One refresh attempt, classified by the gateway:
 * - refreshed: a live session (possibly adopted from another tab).
 * - expiring: the refresh token is definitively dead, but the access
 *   token is still valid until expiresAtMs; the session ends then, with
 *   no further refresh attempts hammering a dead token.
 * - expired: confirmed gone; the person must sign in again.
 * - transient: network / 5xx / rate limit / unknown; retry with backoff
 *   and keep everything on screen.
 */
export type RefreshOutcome =
  | { status: "refreshed"; session: SessionSnapshot }
  | { status: "expiring"; session: SessionSnapshot }
  | { status: "expired" }
  | { status: "transient" };

/** Refresh this long before the access token expires. */
export const SESSION_REFRESH_LEAD_MS = 5 * 60_000;

/** Bounded backoff for transient failures, then a slow steady retry. */
export const SESSION_RETRY_DELAYS_MS = [5_000, 15_000, 45_000, 120_000] as const;
export const SESSION_RETRY_STEADY_MS = 5 * 60_000;

export interface SessionKeeperDependencies {
  refresh(): Promise<RefreshOutcome>;
  onRefreshed(session: SessionSnapshot): void;
  /** A transient failure; attempt counts up from 1 within this cycle. */
  onTransient(attempt: number): void;
  /** Confirmed expiry, fired once per signed-in period. */
  onExpired(): void;
  now?: () => number;
  leadMs?: number;
  retryDelaysMs?: readonly number[];
  steadyRetryMs?: number;
}

export interface SessionKeeper {
  /** Adopt a session (sign-in, token refreshed elsewhere) and schedule. */
  noteSession(session: SessionSnapshot): void;
  /** Signed out or unmounting: cancel timers, ignore in-flight results. */
  stop(): void;
  /**
   * The tab became visible or came back online: refresh now if the token
   * is inside the lead window, already expired, or a retry is pending.
   */
  checkNow(): void;
  /** Force one refresh cycle now (single-flight with any scheduled one). */
  refreshNow(): Promise<RefreshOutcome | null>;
}

export function createSessionKeeper(deps: SessionKeeperDependencies): SessionKeeper {
  const now = deps.now ?? (() => Date.now());
  const leadMs = deps.leadMs ?? SESSION_REFRESH_LEAD_MS;
  const retryDelays = deps.retryDelaysMs ?? SESSION_RETRY_DELAYS_MS;
  const steadyRetryMs = deps.steadyRetryMs ?? SESSION_RETRY_STEADY_MS;

  let timer: ReturnType<typeof setTimeout> | null = null;
  let session: SessionSnapshot | null = null;
  let attempt = 0;
  let expiredReported = false;
  let generation = 0;
  let inFlight: Promise<RefreshOutcome | null> | null = null;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const schedule = (delayMs: number, action: () => void) => {
    clearTimer();
    // setTimeout overflows past ~24.8 days; a 1h access token never gets
    // near it, but an unknown/absurd expiry must not fire immediately.
    timer = setTimeout(action, Math.min(Math.max(0, delayMs), 2_147_483_647));
  };

  const scheduleProactive = () => {
    if (!session) return;
    if (session.expiresAtMs === null) {
      // No expiry known: check again in ten minutes rather than never.
      // The library's own auto-refresh still runs underneath.
      schedule(10 * 60_000, () => void runRefresh());
      return;
    }
    schedule(session.expiresAtMs - leadMs - now(), () => void runRefresh());
  };

  const reportExpired = () => {
    clearTimer();
    session = null;
    attempt = 0;
    if (!expiredReported) {
      expiredReported = true;
      deps.onExpired();
    }
  };

  const handleOutcome = (outcome: RefreshOutcome) => {
    switch (outcome.status) {
      case "refreshed":
        session = outcome.session;
        attempt = 0;
        expiredReported = false;
        deps.onRefreshed(outcome.session);
        scheduleProactive();
        break;
      case "expiring": {
        // Refresh token dead, access token still valid: keep the screen
        // until the real expiry, then end the session exactly once. A
        // fresh sign-in from another tab (noteSession) cancels this.
        session = outcome.session;
        const until = outcome.session.expiresAtMs;
        if (until === null || until <= now()) {
          reportExpired();
        } else {
          schedule(until - now() + 250, reportExpired);
        }
        break;
      }
      case "expired":
        reportExpired();
        break;
      case "transient": {
        attempt += 1;
        deps.onTransient(attempt);
        const delay = retryDelays[attempt - 1] ?? steadyRetryMs;
        schedule(delay, () => void runRefresh());
        break;
      }
    }
  };

  const runRefresh = (): Promise<RefreshOutcome | null> => {
    if (inFlight) return inFlight;
    if (!session) return Promise.resolve(null);
    clearTimer();
    const gen = generation;
    inFlight = (async () => {
      let outcome: RefreshOutcome;
      try {
        outcome = await deps.refresh();
      } catch {
        // The gateway classifies its own failures; a throw here is by
        // definition unclassified, so treat it as transient, never as
        // expiry. Losing a session to a bug would be the worst outcome.
        outcome = { status: "transient" };
      }
      inFlight = null;
      if (gen !== generation) return null; // stopped / superseded meanwhile
      handleOutcome(outcome);
      return outcome;
    })();
    return inFlight;
  };

  return {
    noteSession(next) {
      generation += 1;
      session = next;
      attempt = 0;
      expiredReported = false;
      scheduleProactive();
    },
    stop() {
      generation += 1;
      session = null;
      attempt = 0;
      clearTimer();
    },
    checkNow() {
      if (!session || inFlight) return;
      const due =
        attempt > 0 || session.expiresAtMs === null || session.expiresAtMs - leadMs <= now();
      if (due) void runRefresh();
    },
    refreshNow() {
      return runRefresh();
    },
  };
}

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionKeeper,
  type RefreshOutcome,
  SESSION_REFRESH_LEAD_MS,
  SESSION_RETRY_DELAYS_MS,
} from "./session-keeper";

const T0 = 1_800_000_000_000;
const session = (expiresInMs: number) => ({
  userId: "u1",
  expiresAtMs: T0 + expiresInMs,
});

function keeperWith(outcomes: RefreshOutcome[]) {
  const refresh = vi.fn(async (): Promise<RefreshOutcome> => {
    const next = outcomes.shift();
    if (!next) throw new Error("no outcome queued");
    return next;
  });
  const onRefreshed = vi.fn();
  const onTransient = vi.fn();
  const onExpired = vi.fn();
  const keeper = createSessionKeeper({ refresh, onRefreshed, onTransient, onExpired });
  return { keeper, refresh, onRefreshed, onTransient, onExpired };
}

describe("session keeper", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it("refreshes proactively five minutes before expiry, not before", async () => {
    const { keeper, refresh, onRefreshed } = keeperWith([
      { status: "refreshed", session: session(3_600_000 + 3_600_000) },
    ]);
    keeper.noteSession(session(3_600_000));

    await vi.advanceTimersByTimeAsync(3_600_000 - SESSION_REFRESH_LEAD_MS - 1);
    expect(refresh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onRefreshed).toHaveBeenCalledWith(session(7_200_000));
  });

  it("retries transient failures with bounded backoff, then recovers", async () => {
    const { keeper, refresh, onTransient, onExpired, onRefreshed } = keeperWith([
      { status: "transient" },
      { status: "transient" },
      { status: "refreshed", session: session(7_200_000) },
    ]);
    keeper.noteSession(session(SESSION_REFRESH_LEAD_MS)); // due now

    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onTransient).toHaveBeenCalledWith(1);

    await vi.advanceTimersByTimeAsync(SESSION_RETRY_DELAYS_MS[0] - 1);
    expect(refresh).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(onTransient).toHaveBeenCalledWith(2);

    await vi.advanceTimersByTimeAsync(SESSION_RETRY_DELAYS_MS[1]);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(onRefreshed).toHaveBeenCalledTimes(1);
    expect(onExpired).not.toHaveBeenCalled();
  });

  it("never retries a confirmed expiry and reports it once", async () => {
    const { keeper, refresh, onExpired } = keeperWith([{ status: "expired" }]);
    keeper.noteSession(session(SESSION_REFRESH_LEAD_MS));

    await vi.advanceTimersByTimeAsync(0);
    expect(onExpired).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it("waits for the real expiry when the refresh token is dead but access is valid", async () => {
    const { keeper, refresh, onExpired } = keeperWith([
      { status: "expiring", session: session(120_000) },
    ]);
    keeper.noteSession(session(SESSION_REFRESH_LEAD_MS));

    await vi.advanceTimersByTimeAsync(0);
    expect(onExpired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(onExpired).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onExpired).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1); // no hammering a dead token
  });

  it("a fresh session from another tab cancels a pending expiry", async () => {
    const { keeper, onExpired } = keeperWith([{ status: "expiring", session: session(120_000) }]);
    keeper.noteSession(session(SESSION_REFRESH_LEAD_MS));
    await vi.advanceTimersByTimeAsync(0);

    keeper.noteSession(session(3_600_000)); // other tab signed in / rotated
    await vi.advanceTimersByTimeAsync(600_000);
    expect(onExpired).not.toHaveBeenCalled();
  });

  it("reschedules when another tab refreshes, and checkNow only fires when due", async () => {
    const { keeper, refresh } = keeperWith([{ status: "refreshed", session: session(10_800_000) }]);
    keeper.noteSession(session(3_600_000));
    keeper.checkNow(); // not due: an hour left
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).not.toHaveBeenCalled();

    // Other tab rotated: expiry moves out, the old timer must not fire.
    keeper.noteSession(session(7_200_000));
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(refresh).not.toHaveBeenCalled();

    vi.setSystemTime(T0 + 7_200_000 - SESSION_REFRESH_LEAD_MS);
    keeper.checkNow(); // tab woke up inside the lead window
    await vi.advanceTimersByTimeAsync(0);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("stop cancels timers and ignores an in-flight result (logout)", async () => {
    let release: (outcome: RefreshOutcome) => void = () => {};
    const refresh = vi.fn(
      () =>
        new Promise<RefreshOutcome>((resolve) => {
          release = resolve;
        }),
    );
    const onExpired = vi.fn();
    const onRefreshed = vi.fn();
    const keeper = createSessionKeeper({
      refresh,
      onRefreshed,
      onTransient: vi.fn(),
      onExpired,
    });
    keeper.noteSession(session(SESSION_REFRESH_LEAD_MS));
    const pending = keeper.refreshNow();
    keeper.stop();
    release({ status: "expired" });
    await pending;
    expect(onExpired).not.toHaveBeenCalled();
    expect(onRefreshed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("single-flights refreshNow with a scheduled refresh", async () => {
    const { keeper, refresh } = keeperWith([{ status: "refreshed", session: session(7_200_000) }]);
    keeper.noteSession(session(SESSION_REFRESH_LEAD_MS));
    const a = keeper.refreshNow();
    const b = keeper.refreshNow();
    await vi.advanceTimersByTimeAsync(0);
    await Promise.all([a, b]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});

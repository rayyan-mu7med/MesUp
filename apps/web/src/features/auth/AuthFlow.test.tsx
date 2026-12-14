import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AUTH_MESSAGES, AuthFlowError, type AuthGateway } from "./auth-gateway";
import { AuthFlow, SPLASH_MS, WELCOME_SEEN_STORAGE_KEY } from "./AuthFlow";

beforeEach(() => localStorage.clear());

const USER_ID = "12345678-aaaa-bbbb-cccc-dddddddddddd";

function fakeGateway(overrides: Partial<AuthGateway> = {}): AuthGateway {
  return {
    currentSession: vi.fn(async () => ({ status: "signed-out" as const })),
    onSessionChange: vi.fn(() => () => {}),
    createLinkAttempt: vi.fn(async () => ({
      telegramUrl: "https://t.me/Massuppbot?start=fabricated-token",
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    })),
    requestOtp: vi.fn(async () => {}),
    verifyOtp: vi.fn(async () => USER_ID),
    teamLogin: vi.fn(async () => USER_ID),
    teamSetup: vi.fn(async () => "rasha"),
    refreshSession: vi.fn(async () => ({
      status: "refreshed" as const,
      session: { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 },
    })),
    signOut: vi.fn(async () => {}),
    ...overrides,
  };
}

/** Logged-out start lands on the welcome; "عندي حساب" is the real login. */
async function goToLogin() {
  fireEvent.click(await screen.findByRole("button", { name: "عندي حساب" }));
  await screen.findByRole("heading", { name: "رقم هاتفك" });
}

async function enterPhone() {
  await goToLogin();
  fireEvent.change(screen.getByLabelText(/رقم الهاتف/), { target: { value: "01000000000" } });
}

describe("AuthFlow", () => {
  it("says plainly when the build has no account configuration", () => {
    render(<AuthFlow gateway={null} splashDurationMs={0} />);

    expect(screen.getByText(/تسجيل الدخول غير مهيأ في النسخة دي/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /ابدأ|ادخل/ })).toBeNull();
  });

  it("runs splash, phone, bot link, manual confirmation, code, and session", async () => {
    const gateway = fakeGateway();
    render(<AuthFlow gateway={gateway} splashDurationMs={0} />);
    await enterPhone();

    expect((screen.getByLabelText("الدولة") as HTMLSelectElement).value).toBe("eg");
    // No terms/privacy pages exist, so no such link is drawn.
    expect(screen.queryByRole("link", { name: /شروط|خصوصية/ })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /اربط Telegram وكمل/ }));

    const botLink = await screen.findByRole("link", { name: "افتح بوت Telegram" });
    expect(gateway.createLinkAttempt).toHaveBeenCalledWith("+201000000000");
    expect(botLink.getAttribute("href")).toBe("https://t.me/Massuppbot?start=fabricated-token");
    expect(botLink.getAttribute("target")).toBe("_blank");
    // No status endpoint exists, and the screen does not pretend otherwise.
    expect(screen.getByText(/ما يقدرش يعرف تلقائيًا/)).toBeTruthy();
    expect(screen.queryByText(/\+201000000000/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "شاركت رقمي في البوت، اطلب الكود" }));

    expect(await screen.findByRole("heading", { name: "اكتب الكود من البوت" })).toBeTruthy();
    expect(gateway.requestOtp).toHaveBeenCalledWith("+201000000000");
    // Generic copy: the same screen whether or not the number is linked.
    expect(screen.getByText(/لو الرقم/)).toBeTruthy();
    const resend = screen.getByRole("button", { name: /اطلب كودًا جديدًا بعد/ });
    expect((resend as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("الكود، رقم 1 من 6"), { target: { value: "١٢٣٤٥٦" } });
    fireEvent.click(screen.getByRole("button", { name: "ادخل MesUp" }));

    expect(await screen.findByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
    expect(gateway.verifyOtp).toHaveBeenCalledWith("+201000000000", "123456");
    expect(screen.getByText("12345678…")).toBeTruthy();
    expect(screen.queryByText(USER_ID)).toBeNull();
    expect(screen.getByText(/المحادثات والملف الشخصي لسه مش متاحين/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "حدّث الجلسة" }));
    expect(await screen.findByText("اتحدثت الجلسة ولسه شغالة.")).toBeTruthy();
    expect(gateway.refreshSession).toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "سجّل خروج من كل الأجهزة" }));
    fireEvent.click(screen.getByRole("button", { name: "أيوه، سجّل خروج من كل الأجهزة" }));
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    expect(gateway.signOut).toHaveBeenCalledWith("global");
  });

  it("lets an already linked number ask for a code without linking again", async () => {
    const gateway = fakeGateway({
      verifyOtp: vi.fn(async () => {
        throw new AuthFlowError(AUTH_MESSAGES.codeRejected);
      }),
    });
    render(<AuthFlow gateway={gateway} splashDurationMs={0} />);
    await enterPhone();

    fireEvent.click(screen.getByRole("button", { name: /اطلب كود الدخول على طول/ }));
    expect(await screen.findByRole("heading", { name: "اكتب الكود من البوت" })).toBeTruthy();
    expect(gateway.createLinkAttempt).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("الكود، رقم 1 من 6"), { target: { value: "000000" } });
    fireEvent.click(screen.getByRole("button", { name: "ادخل MesUp" }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect(screen.getByText(/ممكن يكون غلط أو انتهى أو اتستخدم/)).toBeTruthy();
  });

  it("shows the link rate limit and refuses a malformed number locally", async () => {
    const gateway = fakeGateway({
      createLinkAttempt: vi.fn(async () => {
        throw new AuthFlowError(AUTH_MESSAGES.linkRateLimited);
      }),
    });
    render(<AuthFlow gateway={gateway} splashDurationMs={0} />);
    await goToLogin();

    fireEvent.change(screen.getByLabelText(/رقم الهاتف/), { target: { value: "12" } });
    fireEvent.click(screen.getByRole("button", { name: /اربط Telegram وكمل/ }));
    expect(screen.getByText(/مش مكتمل/)).toBeTruthy();
    expect(gateway.createLinkAttempt).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(/رقم الهاتف/), { target: { value: "01000000000" } });
    fireEvent.click(screen.getByRole("button", { name: /اربط Telegram وكمل/ }));
    expect(await screen.findByText(/3 محاولات لنفس الرقم في 15 دقيقة/)).toBeTruthy();
  });

  it("offers a fresh attempt when the link has expired", async () => {
    const gateway = fakeGateway({
      createLinkAttempt: vi.fn(async () => ({
        telegramUrl: "https://t.me/Massuppbot?start=fabricated-token",
        expiresAt: new Date(Date.now() - 1000).toISOString(),
      })),
    });
    render(<AuthFlow gateway={gateway} splashDurationMs={0} />);
    await enterPhone();
    fireEvent.click(screen.getByRole("button", { name: /اربط Telegram وكمل/ }));

    expect(await screen.findByText(/رابط الربط ده انتهى/)).toBeTruthy();
    expect(screen.queryByRole("link", { name: "افتح بوت Telegram" })).toBeNull();
    expect(screen.getByRole("button", { name: "محاولة ربط جديدة" })).toBeTruthy();
  });

  it("opens on the session when one is stored, and signs out this device", async () => {
    const gateway = fakeGateway({
      currentSession: vi.fn(async () => ({
        status: "signed-in" as const,
        session: { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 },
      })),
    });
    render(<AuthFlow gateway={gateway} splashDurationMs={0} />);

    expect(await screen.findByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "سجّل خروج من الجهاز ده" }));
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    expect(gateway.signOut).toHaveBeenCalledWith("local");
  });
});

describe("splash (no buttons, auto-entry)", () => {
  it("is exactly 3.5s, buttonless with From MOX, then the welcome by itself", async () => {
    vi.useFakeTimers();
    try {
      render(<AuthFlow gateway={fakeGateway()} />);
      expect(SPLASH_MS).toBe(3500);
      expect(screen.getByText("From")).toBeTruthy();
      expect(screen.getByText("MOX")).toBeTruthy();
      expect(screen.queryByText(/مراسلة سريعة|بهوية MesUp المستقلة|بنجهّز محادثاتك/)).toBeNull();
      expect(screen.queryAllByRole("button")).toHaveLength(0);
      expect(screen.queryAllByRole("link")).toHaveLength(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(3100);
      });
      expect(screen.queryByRole("heading", { name: "رقم هاتفك" })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(150);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(screen.getByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "رقم هاتفك" })).toBeNull();
      expect(screen.queryByText("MOX")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("checks the session in parallel and goes straight in when signed in", async () => {
    vi.useFakeTimers();
    try {
      const gateway = fakeGateway({
        currentSession: vi.fn(async () => ({
          status: "signed-in" as const,
          session: { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 },
        })),
      });
      render(<AuthFlow gateway={gateway} />);
      expect(gateway.currentSession).toHaveBeenCalled();
      expect(screen.queryAllByRole("button")).toHaveLength(0);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(SPLASH_MS - 300);
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(350);
      });
      expect(screen.getByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "رقم هاتفك" })).toBeNull();
      expect(screen.queryByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeNull();
      expect(screen.queryByRole("button", { name: "اللي بعده" })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the splash for a slow session check instead of flashing login", async () => {
    vi.useFakeTimers();
    try {
      let resolveSession: () => void = () => {};
      const gateway = fakeGateway({
        currentSession: vi.fn(
          () =>
            new Promise<{
              status: "signed-in";
              session: { userId: string; expiresAtMs: number };
            }>((resolve) => {
              resolveSession = () =>
                resolve({
                  status: "signed-in",
                  session: { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 },
                });
            }),
        ),
      });
      render(<AuthFlow gateway={gateway} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(12_000);
      });
      expect(screen.getByText("MOX")).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "رقم هاتفك" })).toBeNull();
      await act(async () => {
        resolveSession();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(screen.getByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("welcome slides (logged-out only)", () => {
  it("walks next, back and dots, then ابدأ دلوقتي opens the real login", async () => {
    render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    expect(await screen.findByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeTruthy();
    // No claim the app does not have, and no language chip to nowhere.
    expect(screen.queryByText(/تشفير|مكالمات|إشعارات|منظم وسريع|العربية/)).toBeNull();
    expect(
      (screen.getByRole("button", { name: "الشريحة اللي قبلها" }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(
      screen.getByRole("button", { name: "الشريحة الأولى" }).getAttribute("aria-current"),
    ).toBe("true");

    fireEvent.click(screen.getByRole("button", { name: "اللي بعده" }));
    expect(screen.getByRole("heading", { name: "كود دخول من Telegram" })).toBeTruthy();
    expect(screen.getByText(/بعد ربط Telegram/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "الشريحة اللي قبلها" }));
    expect(screen.getByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "الشريحة الثالثة" }));
    expect(screen.getByRole("heading", { name: "محادثاتك وجروباتك في مكان واحد" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "اللي بعده" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "ابدأ دلوقتي" }));
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
  });

  it("skip jumps to the last slide, and عندي حساب goes straight to login", async () => {
    render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    await screen.findByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" });

    fireEvent.click(screen.getByRole("button", { name: "تخطي" }));
    expect(screen.getByRole("heading", { name: "محادثاتك وجروباتك في مكان واحد" })).toBeTruthy();
    expect((screen.getByRole("button", { name: "تخطي" }) as HTMLButtonElement).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "عندي حساب" }));
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
  });

  it("answers arrow keys in RTL: left is next, right is back", async () => {
    render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    await screen.findByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" });
    const viewport = screen.getByRole("region", { name: /شرائح الترحيب/ });

    fireEvent.keyDown(viewport, { key: "ArrowLeft" });
    expect(screen.getByRole("heading", { name: "كود دخول من Telegram" })).toBeTruthy();
    fireEvent.keyDown(viewport, { key: "ArrowRight" });
    expect(screen.getByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeTruthy();
  });

  it("shows once per device: first open, then never after skip", async () => {
    const first = render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    expect(await screen.findByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeTruthy();
    expect(localStorage.getItem(WELCOME_SEEN_STORAGE_KEY)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "تخطي" }));
    expect(localStorage.getItem(WELCOME_SEEN_STORAGE_KEY)).toBe("1");
    // Closing on the last slide still counts as having seen it.
    first.unmount();

    render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeNull();
  });

  it("never repeats after finishing with ابدأ دلوقتي or عندي حساب", async () => {
    const finished = render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    await screen.findByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" });
    fireEvent.click(screen.getByRole("button", { name: "الشريحة الثالثة" }));
    fireEvent.click(screen.getByRole("button", { name: "ابدأ دلوقتي" }));
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    finished.unmount();

    const again = render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "اللي بعده" })).toBeNull();
    again.unmount();

    localStorage.clear();
    const haveAccount = render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    await screen.findByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" });
    fireEvent.click(screen.getByRole("button", { name: "عندي حساب" }));
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    haveAccount.unmount();

    render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeNull();
  });

  it("signed-in goes straight in, and logout goes straight to login on later starts", async () => {
    const signedIn = render(
      <AuthFlow
        gateway={fakeGateway({
          currentSession: vi.fn(async () => ({
            status: "signed-in" as const,
            session: { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 },
          })),
        })}
        splashDurationMs={0}
      />,
    );
    expect(await screen.findByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "سجّل خروج من الجهاز ده" }));
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    signedIn.unmount();

    render(<AuthFlow gateway={fakeGateway()} splashDurationMs={0} />);
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "رقمك مش بيظهر للمستخدمين" })).toBeNull();
  });
});

describe("session keeping", () => {
  function controllableGateway(overrides: Partial<AuthGateway> = {}) {
    let listener: ((event: string, session: unknown) => void) | null = null;
    const gateway = fakeGateway({
      onSessionChange: vi.fn((cb) => {
        listener = cb as typeof listener;
        return () => {};
      }),
      ...overrides,
    });
    return { gateway, emit: (event: string, session: unknown) => listener?.(event, session) };
  }

  const signedIn = (expiresInMs: number) =>
    vi.fn(async () => ({
      status: "signed-in" as const,
      session: { userId: USER_ID, expiresAtMs: Date.now() + expiresInMs },
    }));

  it("keeps the session and drafts through a transient refresh failure, then recovers", async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "1");
      localStorage.setItem(`mesup-drafts-${USER_ID}`, JSON.stringify({ c1: "مسودة" }));
      const refreshSession = vi
        .fn()
        .mockResolvedValueOnce({ status: "transient" })
        .mockResolvedValue({
          status: "refreshed",
          session: { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 },
        });
      const { gateway } = controllableGateway({
        currentSession: signedIn(5 * 60_000), // inside the proactive lead
        refreshSession,
      });
      render(<AuthFlow gateway={gateway} splashDurationMs={0} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
      expect(screen.getByText(/لسه بنحاول نجدّد جلستك في الخلفية/)).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "رقم هاتفك" })).toBeNull();
      expect(localStorage.getItem(`mesup-drafts-${USER_ID}`)).toContain("مسودة");

      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000); // first bounded retry
      });
      expect(refreshSession).toHaveBeenCalledTimes(2);
      expect(screen.queryByText(/لسه بنحاول نجدّد جلستك/)).toBeNull();
      expect(screen.getByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the approved expiry copy only on confirmed expiry, drafts preserved", async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "1");
      localStorage.setItem(`mesup-drafts-${USER_ID}`, JSON.stringify({ c1: "مسودة" }));
      const { gateway } = controllableGateway({
        currentSession: signedIn(5 * 60_000),
        refreshSession: vi.fn(async () => ({ status: "expired" as const })),
      });
      render(<AuthFlow gateway={gateway} splashDurationMs={0} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
      expect(screen.getByText("انتهت جلستك، سجل دخول تاني")).toBeTruthy();
      expect(localStorage.getItem(`mesup-drafts-${USER_ID}`)).toContain("مسودة");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rechecks a SIGNED_OUT before tearing down, and follows other-tab sign-in", async () => {
    localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "1");
    const currentSession = vi
      .fn()
      .mockResolvedValueOnce({
        status: "signed-in",
        session: { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 },
      })
      .mockResolvedValueOnce({
        status: "signed-in", // other tab rotated / signed back in
        session: { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 },
      })
      .mockResolvedValue({ status: "signed-out" });
    const { gateway, emit } = controllableGateway({ currentSession });
    render(<AuthFlow gateway={gateway} splashDurationMs={0} />);
    expect(await screen.findByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();

    await act(async () => emit("SIGNED_OUT", null));
    expect(screen.getByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
    expect(screen.queryByText("انتهت جلستك، سجل دخول تاني")).toBeNull();

    await act(async () => emit("SIGNED_OUT", null));
    expect(await screen.findByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
    expect(screen.getByText("انتهت جلستك، سجل دخول تاني")).toBeTruthy();

    await act(async () =>
      emit("SIGNED_IN", { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 }),
    );
    expect(await screen.findByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
  });
});

describe("session check timeout", () => {
  it("never holds the splash on a hung check: login + calm notice, drafts kept, late answer adopts", async () => {
    vi.useFakeTimers();
    try {
      localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "1");
      localStorage.setItem(`mesup-drafts-${USER_ID}`, JSON.stringify({ c1: "مسودة" }));
      let resolveCheck: (value: {
        status: "signed-in";
        session: { userId: string; expiresAtMs: number };
      }) => void = () => {};
      const gateway = fakeGateway({
        currentSession: vi.fn(
          () =>
            new Promise<{
              status: "signed-in";
              session: { userId: string; expiresAtMs: number };
            }>((resolve) => {
              resolveCheck = resolve;
            }),
        ),
      });
      render(<AuthFlow gateway={gateway} splashDurationMs={0} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(6_999);
      });
      expect(screen.queryByRole("heading", { name: "رقم هاتفك" })).toBeNull();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
      });
      expect(screen.getByRole("heading", { name: "رقم هاتفك" })).toBeTruthy();
      expect(screen.getByText(/لسه بنحاول نجدّد جلستك في الخلفية/)).toBeTruthy();
      expect(localStorage.getItem(`mesup-drafts-${USER_ID}`)).toContain("مسودة");

      await act(async () => {
        resolveCheck({
          status: "signed-in",
          session: { userId: USER_ID, expiresAtMs: Date.now() + 3_600_000 },
        });
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("heading", { name: "إنت داخل MesUp" })).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });
});

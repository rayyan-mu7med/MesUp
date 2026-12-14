import { KeyRound, SendHorizontal } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { StatePanel } from "../../components/StatePanel";
import type { ChatGateway } from "../chats/chat-gateway";
import { ChatApp } from "../chats/ChatApp";
import {
  AUTH_MESSAGES,
  AuthFlowError,
  type AuthGateway,
  type LinkAttempt,
  type SessionSnapshot,
} from "./auth-gateway";
import { createSessionKeeper, type SessionKeeper } from "./session-keeper";
import {
  COUNTRIES,
  formatPhoneInput,
  DEFAULT_COUNTRY_ID,
  maskPhone,
  OTHER_COUNTRY_ID,
  toE164,
} from "./phone";
import { emptyOtpSlots, OtpCodeInput } from "./OtpCodeInput";
import { SplashScreen } from "./SplashScreen";
import { WelcomeSlides } from "./WelcomeSlides";

/**
 * The MesUp account flow: welcome, phone number, Telegram linking, login
 * code, and the session itself. A real session hands over to the chat when
 * a chat gateway is wired in — profile setup first, then direct text chat,
 * with a calm not-ready state if the chat schema has not landed yet — and
 * otherwise keeps the plain session screen. No encryption claim anywhere.
 *
 * Linking has no status endpoint on purpose, so this flow never pretends to
 * watch the bot. The person opens the bot, shares their contact there, and
 * says so here; the code request that follows is answered the same way
 * whether or not the number ended up linked.
 */

type Step = "welcome" | "phone" | "link" | "code" | "team" | "team-setup" | "session";

/** The interface waits a minute between code requests; Supabase may too. */
const OTP_COOLDOWN_MS = 60_000;

/**
 * A session check must never hold the splash forever: if the network
 * hangs, proceed to login with the calm retry notice after this long.
 * Nothing is cleared; a late answer can still adopt the session.
 */
export const SESSION_CHECK_TIMEOUT_MS = 7_000;

/** Splash total, entrance to handover: 3.5s (3.2s shown + 0.3s fade). */
export const SPLASH_MS = 3500;
const SPLASH_EXIT_MS = 300;

const GENERIC_ERROR = "حصلت مشكلة غير متوقعة. استنى شوية وحاول تاني.";

/** Rasha's decision (2026-12-13): welcome slides once per device. */
export const WELCOME_SEEN_STORAGE_KEY = "mesup-welcome-seen";

function welcomeSeen(): boolean {
  try {
    return localStorage.getItem(WELCOME_SEEN_STORAGE_KEY) === "1";
  } catch {
    // Blocked storage just means the welcome can show on a fresh start;
    // leaving it still goes to login in this session, so nobody is trapped.
    return false;
  }
}

function rememberWelcomeSeen(): void {
  try {
    localStorage.setItem(WELCOME_SEEN_STORAGE_KEY, "1");
  } catch {
    // As with the theme, blocked storage must not block getting to login.
  }
}

function minutesSeconds(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

interface AuthFlowProps {
  /** Null when this build has no account configuration at all. */
  gateway: AuthGateway | null;
  /** Messaging, on the same Supabase client. Absent keeps the session screen. */
  chatGateway?: ChatGateway | null;
  /** Tests only; the app always uses SPLASH_MS. */
  splashDurationMs?: number;
  /** Preview/dev internal team login. Default off; never in production. */
  internalTeamLogin?: boolean;
}

export function AuthFlow({
  gateway,
  chatGateway,
  splashDurationMs = SPLASH_MS,
  internalTeamLogin = false,
}: AuthFlowProps) {
  const [step, setStep] = useState<Step>(() => (welcomeSeen() ? "phone" : "welcome"));
  const setupPendingRef = useRef(false);
  const [checkingSession, setCheckingSession] = useState(gateway !== null);
  const [userId, setUserId] = useState<string | null>(null);
  const [countryId, setCountryId] = useState(DEFAULT_COUNTRY_ID);
  const [manualCode, setManualCode] = useState("");
  const [nationalNumber, setNationalNumber] = useState("");
  const [phone, setPhone] = useState<string | null>(null);
  const [link, setLink] = useState<LinkAttempt | null>(null);
  const [codeSlots, setCodeSlots] = useState<string[]>(emptyOtpSlots);
  const [otpRequestedAt, setOtpRequestedAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmGlobalSignOut, setConfirmGlobalSignOut] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [teamUsername, setTeamUsername] = useState("");
  const [teamPassword, setTeamPassword] = useState("");
  // One-time team setup link: token arrives in the URL fragment (never
  // sent to a server), is read once, and the fragment is cleared.
  const [setupToken] = useState<string | null>(() => {
    if (!internalTeamLogin || typeof window === "undefined") return null;
    const match = window.location.hash.match(/^#team-setup=([A-Za-z0-9_-]{43})$/);
    return match?.[1] ?? null;
  });
  const [setupPassword, setSetupPassword] = useState("");
  const [setupPasswordAgain, setSetupPasswordAgain] = useState("");
  /** Calm background-retry banner; never replaces the chat screen. */
  const [sessionNotice, setSessionNotice] = useState<string | null>(null);
  const keeperRef = useRef<SessionKeeper | null>(null);
  const intentionalSignOutRef = useRef(false);
  const userIdRef = useRef<string | null>(null);
  const [splashMinDone, setSplashMinDone] = useState(splashDurationMs <= 0);
  const [splashGone, setSplashGone] = useState(splashDurationMs <= 0);

  // A stored session wins over the welcome screen, and session changes from
  // another tab or a refresh are followed rather than fought. The keeper
  // refreshes proactively in the background: transient trouble shows a
  // calm banner and keeps the chat (and its drafts) exactly as it was;
  // only a confirmed expiry goes to login, with the approved copy.
  useEffect(() => {
    if (!gateway) return;
    let active = true;
    let confirmGeneration = 0;

    const adopt = (session: SessionSnapshot) => {
      confirmGeneration += 1;
      intentionalSignOutRef.current = false;
      userIdRef.current = session.userId;
      rememberWelcomeSeen();
      setUserId(session.userId);
      setSessionNotice(null);
      if (!setupPendingRef.current) setStep("session");
      keeper.noteSession(session);
    };

    const endSession = (expired: boolean) => {
      confirmGeneration += 1;
      keeper.stop();
      userIdRef.current = null;
      setUserId(null);
      setSessionNotice(null);
      setStep((previous) => (previous === "session" ? "phone" : previous));
      if (expired) setError(AUTH_MESSAGES.sessionExpired);
    };

    const withSessionTimeout = <T,>(pending: Promise<T>, fallback: T): Promise<T> =>
      Promise.race([
        pending,
        new Promise<T>((resolve) => setTimeout(() => resolve(fallback), SESSION_CHECK_TIMEOUT_MS)),
      ]);

    const keeper = createSessionKeeper({
      refresh: () => gateway.refreshSession(),
      onRefreshed: (session) => {
        if (!active) return;
        userIdRef.current = session.userId;
        setUserId(session.userId);
        setSessionNotice(null);
      },
      onTransient: () => {
        if (active) setSessionNotice(AUTH_MESSAGES.sessionRetrying);
      },
      onExpired: () => {
        if (active) endSession(true);
      },
    });
    keeperRef.current = keeper;

    const unsubscribe = gateway.onSessionChange((event, session) => {
      if (!active) return;
      if (session) {
        // Sign-in here or in another tab, or a rotation either tab made.
        if (event === "TOKEN_REFRESHED" && userIdRef.current === session.userId) {
          keeper.noteSession(session);
          setSessionNotice(null);
        } else {
          adopt(session);
        }
        return;
      }
      if (event !== "SIGNED_OUT") return; // e.g. INITIAL_SESSION with none
      if (intentionalSignOutRef.current) {
        intentionalSignOutRef.current = false;
        endSession(false);
        return;
      }
      if (!userIdRef.current) return; // was never signed in this tab
      // Do not tear down the chat on the event alone: re-read first. The
      // other tab may have signed straight back in, or rotated a fresh
      // session into storage; only a confirmed absence ends this tab.
      const generation = ++confirmGeneration;
      void withSessionTimeout(gateway.currentSession(), {
        status: "unavailable" as const,
      }).then((current) => {
        if (!active || generation !== confirmGeneration) return;
        if (current.status === "signed-in") {
          adopt(current.session);
        } else if (current.status === "unavailable") {
          setSessionNotice(AUTH_MESSAGES.sessionRetrying);
          keeper.checkNow();
        } else {
          endSession(true);
        }
      });
    });

    const onWake = () => {
      if (document.visibilityState === "visible") keeper.checkNow();
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("online", onWake);

    // Startup read: unavailable is not signed-out. Retry a few bounded
    // times in the background; a session event can adopt at any point.
    const startupDelays = [2_000, 5_000, 15_000];
    const checkStartup = (attempt: number) => {
      const pending = gateway.currentSession();
      // A hung check that eventually answers signed-in still adopts,
      // even after the timeout already sent us to the login screen.
      void pending.then((current) => {
        if (active && current.status === "signed-in") adopt(current.session);
      });
      void withSessionTimeout(pending, { status: "unavailable" as const })
        .then((current) => {
          if (!active) return;
          if (current.status === "signed-in") {
            adopt(current.session);
          } else if (current.status === "unavailable") {
            setSessionNotice(AUTH_MESSAGES.sessionRetrying);
            const delay = startupDelays[attempt];
            if (delay !== undefined) setTimeout(() => active && checkStartup(attempt + 1), delay);
          }
        })
        .finally(() => {
          if (active && attempt === 0) setCheckingSession(false);
        });
    };
    checkStartup(0);

    return () => {
      active = false;
      unsubscribe();
      keeper.stop();
      keeperRef.current = null;
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("online", onWake);
    };
  }, [gateway]);

  useEffect(() => {
    if (!setupToken) return;
    setupPendingRef.current = true;
    window.history.replaceState(null, "", window.location.pathname + window.location.search);
    setStep("team-setup");
  }, [setupToken]);

  /* Splash, app start only: the session check above runs in parallel.
   * The splash leaves after its minimum AND a resolved session, so a slow
   * check holds the splash instead of flashing the wrong screen. Once
   * gone it never returns for internal navigation or sign-out. */
  useEffect(() => {
    if (splashDurationMs <= 0) return;
    const timer = setTimeout(
      () => setSplashMinDone(true),
      Math.max(0, splashDurationMs - SPLASH_EXIT_MS),
    );
    return () => clearTimeout(timer);
  }, [splashDurationMs]);
  const splashLeaving = splashMinDone && !checkingSession && !splashGone;
  useEffect(() => {
    if (!splashLeaving) return;
    const timer = setTimeout(() => setSplashGone(true), SPLASH_EXIT_MS);
    return () => clearTimeout(timer);
  }, [splashLeaving]);
  /* After the splash: a signed-in person is already on "session" and
   * never sees the welcome. Per Rasha's 2026-12-13 decision, a logged-out
   * first open on this device lands on her three welcome slides once;
   * skipping, finishing, or "عندي حساب" records that, and later starts
   * (including after sign-out) go straight to the real phone / Telegram
   * login. The white bubble logo stays splash-only. */

  // One clock for the link countdown and the code cooldown.
  useEffect(() => {
    if (step !== "link" && step !== "code") return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [step]);

  if (!splashGone) {
    return <SplashScreen leaving={splashLeaving} />;
  }
  if (!gateway) {
    return (
      <main className="auth-main">
        <StatePanel
          kind="error"
          title="تسجيل الدخول غير مهيأ في النسخة دي"
          description="إعدادات خدمة الحسابات مش موجودة في البناء ده، فمفيش دخول ولا محادثات هنا دلوقتي."
        />
      </main>
    );
  }
  if (checkingSession) {
    // Only reachable when tests skip the splash; never flash a screen
    // before the session is known.
    return null;
  }
  if (step === "welcome") {
    return (
      <WelcomeSlides
        onSkip={rememberWelcomeSeen}
        onDone={() => {
          rememberWelcomeSeen();
          setStep("phone");
        }}
      />
    );
  }

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (caught) {
      setError(caught instanceof AuthFlowError ? caught.message : GENERIC_ERROR);
    } finally {
      setBusy(false);
    }
  };

  const enteredPhone = (): string | null => {
    const callingCode =
      countryId === OTHER_COUNTRY_ID
        ? manualCode
        : (COUNTRIES.find((country) => country.id === countryId)?.code ?? "");
    const e164 = toE164(callingCode, nationalNumber);
    if (!e164) {
      setError("الرقم ده مش مكتمل أو شكله مش صح. راجع كود الدولة والرقم وحاول تاني.");
      return null;
    }
    return e164;
  };

  const startLinking = (phoneE164: string) =>
    run(async () => {
      const attempt = await gateway.createLinkAttempt(phoneE164);
      setPhone(phoneE164);
      setLink(attempt);
      setStep("link");
    });

  const requestCode = (phoneE164: string) =>
    run(async () => {
      await gateway.requestOtp(phoneE164);
      setPhone(phoneE164);
      setCodeSlots(emptyOtpSlots());
      setOtpRequestedAt(Date.now());
      setNow(Date.now());
      setStep("code");
    });

  const alerts = (
    <>
      {error ? (
        <p className="auth-alert auth-alert--error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="auth-alert" role="status">
          {notice}
        </p>
      ) : null}
      {sessionNotice ? (
        <p className="auth-alert" role="status">
          {sessionNotice}
        </p>
      ) : null}
    </>
  );

  if (step === "phone") {
    const submit = (event: FormEvent) => {
      event.preventDefault();
      const e164 = enteredPhone();
      if (e164) void startLinking(e164);
    };
    return (
      <main className="auth-main">
        <section className="auth-card" aria-labelledby="phone-title">
          <p className="auth-card__eyebrow">حساب MesUp</p>
          <h1 className="auth-card__title" id="phone-title">
            رقم هاتفك
          </h1>
          <p className="auth-card__lead">
            اكتب الرقم اللي حساب Telegram بتاعك معمول بيه. أول مرة هنرّبطه بالبوت، وبعدها كود الدخول
            بيوصلك هناك. رقمك مش هيظهر لمستخدمين تانيين.
          </p>
          {alerts}
          <form className="auth-form" onSubmit={submit}>
            <div className="auth-phone-field">
              <label className="auth-field auth-field--country">
                <span>الدولة</span>
                <select
                  value={countryId}
                  onChange={(event) => {
                    setCountryId(event.target.value);
                    setNationalNumber((value) => formatPhoneInput(event.target.value, value));
                  }}
                  disabled={busy}
                >
                  {COUNTRIES.map((country) => (
                    <option key={country.id} value={country.id}>
                      {country.name} ({"\u2066"}+{country.code}
                      {"\u2069"})
                    </option>
                  ))}
                  <option value={OTHER_COUNTRY_ID}>دولة تانية…</option>
                </select>
              </label>
              {countryId === OTHER_COUNTRY_ID ? (
                <label className="auth-field">
                  <span>كود الدولة</span>
                  <input
                    dir="ltr"
                    inputMode="tel"
                    autoComplete="tel-country-code"
                    placeholder="+353"
                    value={manualCode}
                    onChange={(event) => setManualCode(event.target.value)}
                    disabled={busy}
                  />
                </label>
              ) : null}
              <label className="auth-field auth-field--number">
                <span>رقم الهاتف</span>
                <input
                  dir="ltr"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel-national"
                  value={nationalNumber}
                  onChange={(event) =>
                    setNationalNumber(formatPhoneInput(countryId, event.target.value))
                  }
                  disabled={busy}
                />
                <small>
                  من غير كود الدولة، والصفر اللي في الأول اختياري. الرقم الكامل بكود الدولة (+20…)
                  شغال كمان.
                </small>
              </label>
            </div>
            <div className="auth-paths">
              <button className="auth-path auth-path--primary" type="submit" disabled={busy}>
                <span className="auth-path__tile" aria-hidden="true">
                  <SendHorizontal size={22} strokeWidth={2} />
                </span>
                <span className="auth-path__text">
                  <strong>{busy ? "بنجهّز رابط الربط…" : "اربط Telegram وكمل"}</strong>
                  <small>أول مرة هنا: اربط رقمك ببوت MesUp، وبعدها كود الدخول يوصلك هناك.</small>
                </span>
              </button>
              <button
                className="auth-path"
                type="button"
                disabled={busy}
                onClick={() => {
                  const e164 = enteredPhone();
                  if (e164) void requestCode(e164);
                }}
              >
                <span className="auth-path__tile" aria-hidden="true">
                  <KeyRound size={22} strokeWidth={2} />
                </span>
                <span className="auth-path__text">
                  <strong>اطلب كود الدخول على طول</strong>
                  <small>لو ربطت Telegram قبل كده، من غير ما تربط من جديد.</small>
                </span>
              </button>
            </div>
          </form>
          <p className="ds-note auth-note">
            حدود واضحة: رابط الربط صالح 10 دقائق، وبحد أقصى 3 محاولات ربط لنفس الرقم في 15 دقيقة.
          </p>
          {internalTeamLogin ? (
            <button
              className="auth-link-button"
              type="button"
              disabled={busy}
              onClick={() => setStep("team")}
            >
              دخول فريق MesUp الداخلي (بريفيو)
            </button>
          ) : null}
        </section>
      </main>
    );
  }

  if (step === "team-setup" && internalTeamLogin && setupToken) {
    const submitSetup = (event: FormEvent) => {
      event.preventDefault();
      if (setupPassword.length < 8) {
        setError("كلمة السر لازم تبقى 8 محارف على الأقل.");
        return;
      }
      if (setupPassword !== setupPasswordAgain) {
        setError("كلمتين السر مش زي بعض. راجعهم وحاول تاني.");
        return;
      }
      void run(async () => {
        const username = await gateway.teamSetup(setupToken, setupPassword);
        setSetupPassword("");
        setSetupPasswordAgain("");
        setupPendingRef.current = false;
        if (username) setTeamUsername(username);
        setNotice("اتظبطت كلمة سر الفريق. ادخل بيها دلوقتي باسم المستخدم بتاعك.");
        setStep("team");
      });
    };
    return (
      <main className="auth-main">
        <section className="auth-card" aria-labelledby="team-setup-title">
          <p className="auth-card__eyebrow">بريفيو داخلي</p>
          <h1 className="auth-card__title" id="team-setup-title">
            اختار كلمة سر الفريق
          </h1>
          <p className="auth-card__lead">
            دي خطوة مرة واحدة لحسابك على البريفيو بس. اختار كلمة سر جديدة 8 محارف على الأقل، محدش
            غيرك هيعرفها، والرابط ده بيتلغي بعد الاستخدام.
          </p>
          {alerts}
          <form className="auth-form" onSubmit={submitSetup}>
            <label className="auth-field">
              <span>كلمة السر الجديدة</span>
              <input
                dir="ltr"
                type="password"
                autoComplete="new-password"
                value={setupPassword}
                onChange={(event) => setSetupPassword(event.target.value)}
                disabled={busy}
                required
              />
            </label>
            <label className="auth-field">
              <span>كلمة السر تاني</span>
              <input
                dir="ltr"
                type="password"
                autoComplete="new-password"
                value={setupPasswordAgain}
                onChange={(event) => setSetupPasswordAgain(event.target.value)}
                disabled={busy}
                required
              />
            </label>
            <button className="auth-path auth-path--primary" type="submit" disabled={busy}>
              <span className="auth-path__text">
                <strong>{busy ? "بنظبطها…" : "احفظ كلمة السر"}</strong>
              </span>
            </button>
          </form>
        </section>
      </main>
    );
  }

  if (step === "team" && internalTeamLogin) {
    const submitTeam = (event: FormEvent) => {
      event.preventDefault();
      void run(async () => {
        const signedInUserId = await gateway.teamLogin(teamUsername.trim(), teamPassword);
        setTeamPassword("");
        rememberWelcomeSeen();
        userIdRef.current = signedInUserId;
        setUserId(signedInUserId);
        setStep("session");
      });
    };
    return (
      <main className="auth-main">
        <section className="auth-card" aria-labelledby="team-title">
          <p className="auth-card__eyebrow">بريفيو داخلي</p>
          <h1 className="auth-card__title" id="team-title">
            دخول فريق MesUp
          </h1>
          <p className="auth-card__lead">
            ده دخول داخلي للفريق على البريفيو بس، باسم المستخدم وكلمة سر الفريق. مش متاح في النسخة
            العامة.
          </p>
          {alerts}
          <form className="auth-form" onSubmit={submitTeam}>
            <label className="auth-field">
              <span>اسم المستخدم</span>
              <input
                dir="ltr"
                autoComplete="username"
                value={teamUsername}
                onChange={(event) => setTeamUsername(event.target.value)}
                disabled={busy}
                required
              />
            </label>
            <label className="auth-field">
              <span>كلمة السر</span>
              <input
                dir="ltr"
                type="password"
                autoComplete="current-password"
                value={teamPassword}
                onChange={(event) => setTeamPassword(event.target.value)}
                disabled={busy}
                required
              />
            </label>
            <button className="auth-path auth-path--primary" type="submit" disabled={busy}>
              <span className="auth-path__text">
                <strong>{busy ? "بندخّلك…" : "ادخل"}</strong>
              </span>
            </button>
            <button
              className="auth-link-button"
              type="button"
              disabled={busy}
              onClick={() => setStep("phone")}
            >
              رجوع لدخول رقم الهاتف
            </button>
          </form>
        </section>
      </main>
    );
  }

  if (step === "link" && phone && link) {
    const remainingMs = Date.parse(link.expiresAt) - now;
    const expired = !Number.isFinite(remainingMs) || remainingMs <= 0;
    return (
      <main className="auth-main">
        <section className="auth-card" aria-labelledby="link-title">
          <p className="auth-card__eyebrow">ربط Telegram</p>
          <h1 className="auth-card__title" id="link-title">
            شارك رقمك في البوت
          </h1>
          <p className="auth-card__lead">
            الرقم اللي كتبته{" "}
            <span dir="ltr" className="auth-phone">
              {maskPhone(phone)}
            </span>
            . عشان نتأكد إنه رقم حساب Telegram نفسه، المشاركة لازم تحصل من جوه البوت بزر Telegram
            الرسمي، مش بكتابة الرقم.
          </p>
          {alerts}
          <ol className="auth-steps">
            <li>افتح بوت MesUp من الزر اللي تحت واضغط Start.</li>
            <li>اضغط «مشاركة رقم الهاتف» في البوت ووافق.</li>
            <li>ارجع للشاشة دي وقولنا إنك شاركته، وهنطلب كود الدخول.</li>
          </ol>
          {expired ? (
            <p className="auth-alert auth-alert--error" role="alert">
              رابط الربط ده انتهى. ابدأ محاولة جديدة، وخليك فاكر إن الحد 3 محاولات لنفس الرقم في 15
              دقيقة.
            </p>
          ) : (
            <>
              <a
                className="button button--primary"
                href={link.telegramUrl}
                target="_blank"
                rel="noreferrer"
              >
                افتح بوت Telegram
              </a>
              <p className="ds-note auth-note">
                الرابط لمرة واحدة وبينتهي بعد <span dir="ltr">{minutesSeconds(remainingMs)}</span>.
                MesUp ما يقدرش يعرف تلقائيًا إنك شاركت الرقم، فالتأكيد منك إنت.
              </p>
            </>
          )}
          <div className="auth-actions">
            {!expired ? (
              <button
                className="button button--secondary"
                type="button"
                disabled={busy}
                onClick={() => void requestCode(phone)}
              >
                {busy ? "بنطلب الكود…" : "شاركت رقمي في البوت، اطلب الكود"}
              </button>
            ) : null}
            <button
              className="button button--quiet"
              type="button"
              disabled={busy}
              onClick={() => void startLinking(phone)}
            >
              محاولة ربط جديدة
            </button>
            <button
              className="button button--quiet"
              type="button"
              disabled={busy}
              onClick={() => {
                setError(null);
                setStep("phone");
              }}
            >
              غيّر الرقم
            </button>
          </div>
        </section>
      </main>
    );
  }

  if (step === "code" && phone) {
    const cooldownMs = otpRequestedAt ? otpRequestedAt + OTP_COOLDOWN_MS - now : 0;
    const cooldownSeconds = Math.max(0, Math.ceil(cooldownMs / 1000));
    const code = codeSlots.join("");
    const codeComplete = codeSlots.every((slot) => slot !== "");
    const submit = (event: FormEvent) => {
      event.preventDefault();
      if (!codeComplete) return;
      void run(async () => {
        const signedInUserId = await gateway.verifyOtp(phone, code);
        userIdRef.current = signedInUserId;
        setUserId(signedInUserId);
        // The SIGNED_IN event normally starts the keeper; this covers a
        // missed event so proactive refresh is never left unarmed.
        void gateway.currentSession().then((current) => {
          if (current.status === "signed-in") keeperRef.current?.noteSession(current.session);
        });
        setCodeSlots(emptyOtpSlots());
        setStep("session");
      });
    };
    return (
      <main className="auth-main">
        <section className="auth-card" aria-labelledby="code-title">
          <p className="auth-card__eyebrow">كود الدخول</p>
          <h1 className="auth-card__title" id="code-title">
            اكتب الكود من البوت
          </h1>
          <p className="auth-card__lead">
            لو الرقم{" "}
            <span dir="ltr" className="auth-phone">
              {maskPhone(phone)}
            </span>{" "}
            مربوط ببوت MesUp، كود من 6 أرقام هيوصلك هناك. ما تشاركش الكود مع أي حد؛ فريق MesUp عمره
            ما هيطلبه منك.
          </p>
          {alerts}
          <form className="auth-form" onSubmit={submit}>
            <OtpCodeInput slots={codeSlots} onChange={setCodeSlots} disabled={busy} />
            <button
              className="button button--primary"
              type="submit"
              disabled={busy || !codeComplete}
            >
              {busy ? "بنتأكد من الكود…" : "ادخل MesUp"}
            </button>
          </form>
          <div className="auth-actions">
            <button
              className="button button--quiet"
              type="button"
              disabled={busy || cooldownSeconds > 0}
              onClick={() => void requestCode(phone)}
            >
              {cooldownSeconds > 0 ? (
                <>
                  اطلب كودًا جديدًا بعد{"\u00a0"}
                  <span dir="ltr">{minutesSeconds(cooldownMs)}</span>
                </>
              ) : (
                "اطلب كودًا جديدًا"
              )}
            </button>
            <button
              className="button button--quiet"
              type="button"
              disabled={busy}
              onClick={() => {
                setError(null);
                setStep("phone");
              }}
            >
              غيّر الرقم أو اربط من جديد
            </button>
          </div>
          <p className="ds-note auth-note">
            الواجهة بتستنى دقيقة بين كل طلب كود والتاني، وخدمة الحسابات ممكن ترفض الطلبات الكتير
            لفترة أطول. الكود لمرة واحدة وله عمر قصير.
          </p>
        </section>
      </main>
    );
  }

  if (step === "session" && userId) {
    const signOutAndReset = async (scope: "local" | "global") => {
      // Mark it ours so the SIGNED_OUT event is not read as an expiry.
      // Drafts stay on the device either way; nothing here clears them.
      intentionalSignOutRef.current = true;
      try {
        await gateway.signOut(scope);
      } catch (caught) {
        intentionalSignOutRef.current = false;
        // Only fixed Arabic copy crosses into the chat screen.
        throw caught instanceof AuthFlowError ? caught : new AuthFlowError(GENERIC_ERROR);
      }
      keeperRef.current?.stop();
      userIdRef.current = null;
      setSessionNotice(null);
      setUserId(null);
      setPhone(null);
      setLink(null);
      setCodeSlots(emptyOtpSlots());
      setOtpRequestedAt(null);
      setConfirmGlobalSignOut(false);
      rememberWelcomeSeen();
      setStep("phone");
    };
    if (chatGateway) {
      return (
        <>
          {sessionNotice ? (
            <p className="session-notice" role="status">
              {sessionNotice}
            </p>
          ) : null}
          <ChatApp userId={userId} gateway={chatGateway} onSignOut={signOutAndReset} />
        </>
      );
    }
    const signOut = (scope: "local" | "global") => run(() => signOutAndReset(scope));
    return (
      <main className="auth-main">
        <section className="auth-card" aria-labelledby="session-title">
          <p className="auth-card__eyebrow">جلستك</p>
          <h1 className="auth-card__title" id="session-title">
            إنت داخل MesUp
          </h1>
          <p className="auth-card__lead">
            الحساب والجلسة شغالين في نسخة الاختبار دي. المحادثات والملف الشخصي لسه مش متاحين، فدي
            آخر شاشة دلوقتي.
          </p>
          {alerts}
          <dl className="auth-session">
            <div>
              <dt>معرّف المستخدم (مختصر)</dt>
              <dd dir="ltr">{userId.slice(0, 8)}…</dd>
            </div>
            <div>
              <dt>حالة الجلسة</dt>
              <dd>نشطة على الجهاز ده</dd>
            </div>
          </dl>
          <div className="auth-actions">
            <button
              className="button button--secondary"
              type="button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const outcome = await gateway.refreshSession();
                  if (outcome.status === "expired") {
                    keeperRef.current?.stop();
                    userIdRef.current = null;
                    setUserId(null);
                    setSessionNotice(null);
                    setStep("phone");
                    throw new AuthFlowError(AUTH_MESSAGES.sessionExpired);
                  }
                  if (outcome.status === "transient") {
                    // Keep the session screen; the keeper retries behind it.
                    setSessionNotice(AUTH_MESSAGES.sessionRetrying);
                    keeperRef.current?.checkNow();
                    return;
                  }
                  userIdRef.current = outcome.session.userId;
                  setUserId(outcome.session.userId);
                  if (outcome.status === "refreshed") {
                    keeperRef.current?.noteSession(outcome.session);
                    setSessionNotice(null);
                    setNotice("اتحدثت الجلسة ولسه شغالة.");
                  } else {
                    setSessionNotice(AUTH_MESSAGES.sessionRetrying);
                  }
                })
              }
            >
              {busy ? "بنحدّث…" : "حدّث الجلسة"}
            </button>
            <button
              className="button button--quiet"
              type="button"
              disabled={busy}
              onClick={() => void signOut("local")}
            >
              سجّل خروج من الجهاز ده
            </button>
            {confirmGlobalSignOut ? (
              <>
                <p className="ds-note ds-note--warning">
                  ده هيسجّل خروجك من كل الأجهزة اللي إنت داخل منها، ومنها الجهاز ده.
                </p>
                <button
                  className="button button--danger"
                  type="button"
                  disabled={busy}
                  onClick={() => void signOut("global")}
                >
                  أيوه، سجّل خروج من كل الأجهزة
                </button>
                <button
                  className="button button--quiet"
                  type="button"
                  disabled={busy}
                  onClick={() => setConfirmGlobalSignOut(false)}
                >
                  إلغاء
                </button>
              </>
            ) : (
              <button
                className="button button--quiet"
                type="button"
                disabled={busy}
                onClick={() => setConfirmGlobalSignOut(true)}
              >
                سجّل خروج من كل الأجهزة
              </button>
            )}
          </div>
        </section>
      </main>
    );
  }

  // A step whose data vanished (for example a session lost mid-flow) goes
  // back to the phone screen rather than rendering a dead end.
  return (
    <main className="auth-main">
      <StatePanel
        kind="error"
        title="نبدأ من الأول"
        description="حالة الشاشة اتغيرت. حدّث الصفحة وابدأ تاني برقم هاتفك."
      />
    </main>
  );
}

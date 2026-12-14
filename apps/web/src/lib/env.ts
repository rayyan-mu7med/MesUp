export interface PublicEnv {
  supabase: { url: string; anonKey: string } | null;
  telegramWorkerUrl: string | null;
  /** Preview/dev internal team login UI. Default off; production never sets it. */
  internalTeamLogin: boolean;
  /** Separate preview team-login Worker. Null unless explicitly configured. */
  teamLoginWorkerUrl: string | null;
}

type EnvSource = Record<string, string | undefined>;

function clean(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Validate a public service URL from build-time configuration. HTTPS is
 * required everywhere except a local development server, and credentials,
 * query strings, and fragments are refused so a pasted secret or one-off
 * link can never quietly become a service base URL. The returned value has
 * no trailing slash, so callers can append a path directly.
 */
function publicServiceUrl(value: string, name: string): string {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`قيمة ${name} ليست رابطًا صحيحًا.`);
  }
  const local = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(local && parsed.protocol === "http:")) {
    throw new Error(`لازم ${name} يستخدم HTTPS خارج التطوير المحلي.`);
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error(`لازم ${name} يبقى رابط خدمة نظيفًا من غير بيانات دخول أو إضافات.`);
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
}

/**
 * Public build-time configuration only: the Supabase project URL and its
 * publishable (anon) key, plus the Telegram OTP Worker URL. Every value is
 * optional as a whole so an unconfigured build can say so honestly instead
 * of crashing, but a half-configured Supabase client is a clear startup
 * error instead of a mysterious network failure later.
 *
 * There is deliberately no default Worker URL. The deployed spike Worker is
 * a development service with its own link registry; a build that silently
 * fell back to it could point another environment's accounts at the wrong
 * registry. Each deployment names its Worker explicitly.
 */
export function parsePublicEnv(source: EnvSource): PublicEnv {
  const supabaseUrl = clean(source.VITE_SUPABASE_URL);
  const supabaseAnonKey = clean(source.VITE_SUPABASE_ANON_KEY);
  const telegramWorkerUrl = clean(source.VITE_TELEGRAM_WORKER_URL);

  if (Boolean(supabaseUrl) !== Boolean(supabaseAnonKey)) {
    throw new Error(
      "إعداد Supabase ناقص: لازم VITE_SUPABASE_URL وVITE_SUPABASE_ANON_KEY يبقوا موجودين معًا أو غايبين معًا.",
    );
  }

  return {
    supabase:
      supabaseUrl && supabaseAnonKey
        ? { url: publicServiceUrl(supabaseUrl, "VITE_SUPABASE_URL"), anonKey: supabaseAnonKey }
        : null,
    telegramWorkerUrl: telegramWorkerUrl
      ? publicServiceUrl(telegramWorkerUrl, "VITE_TELEGRAM_WORKER_URL")
      : null,
    internalTeamLogin: clean(source.VITE_INTERNAL_TEAM_LOGIN) === "true",
    teamLoginWorkerUrl: clean(source.VITE_TEAM_LOGIN_WORKER_URL)
      ? publicServiceUrl(
          clean(source.VITE_TEAM_LOGIN_WORKER_URL) as string,
          "VITE_TEAM_LOGIN_WORKER_URL",
        )
      : null,
  };
}

/** The account flow needs Supabase and the Worker together, or neither. */
export function authConfigured(
  env: PublicEnv,
): env is PublicEnv & { supabase: { url: string; anonKey: string }; telegramWorkerUrl: string } {
  return env.supabase !== null && env.telegramWorkerUrl !== null;
}

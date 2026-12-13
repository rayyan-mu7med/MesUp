export interface PublicEnv {
  supabase: { url: string; anonKey: string } | null;
  telegramBotUsername: string | null;
}

type EnvSource = Record<string, string | undefined>;

function clean(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

/**
 * Phase 1 runs without external services. Future public configuration is
 * therefore optional as a whole, but a half-configured Supabase client is a
 * clear startup error instead of a mysterious network failure later.
 */
export function parsePublicEnv(source: EnvSource): PublicEnv {
  const supabaseUrl = clean(source.VITE_SUPABASE_URL);
  const supabaseAnonKey = clean(source.VITE_SUPABASE_ANON_KEY);

  if (Boolean(supabaseUrl) !== Boolean(supabaseAnonKey)) {
    throw new Error(
      "إعداد Supabase ناقص: لازم VITE_SUPABASE_URL وVITE_SUPABASE_ANON_KEY يبقوا موجودين معًا أو غايبين معًا.",
    );
  }

  if (supabaseUrl) {
    let parsed: URL;
    try {
      parsed = new URL(supabaseUrl);
    } catch {
      throw new Error("قيمة VITE_SUPABASE_URL ليست رابطًا صحيحًا.");
    }
    if (parsed.protocol !== "https:" && parsed.hostname !== "localhost") {
      throw new Error("لازم VITE_SUPABASE_URL يستخدم HTTPS خارج التطوير المحلي.");
    }
  }

  return {
    supabase:
      supabaseUrl && supabaseAnonKey ? { url: supabaseUrl, anonKey: supabaseAnonKey } : null,
    telegramBotUsername: clean(source.VITE_TELEGRAM_BOT_USERNAME),
  };
}

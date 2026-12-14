import { useMemo, useState } from "react";
import { AppShell } from "../components/AppShell";
import { StatePanel } from "../components/StatePanel";
import { AuthFlow } from "../features/auth/AuthFlow";
import { createAuthGateway } from "../features/auth/auth-gateway";
import { createSupabaseChatGateway } from "../features/chats/chat-gateway";
import { authConfigured, parsePublicEnv } from "../lib/env";
import { createMesUpSupabaseClient } from "../lib/supabase-client";
import { applyTheme, initialTheme, type Theme } from "../lib/theme";

export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const { gateway, chatGateway, configError, internalTeamLogin } = useMemo(() => {
    try {
      const env = parsePublicEnv(import.meta.env);
      if (!authConfigured(env)) {
        // Supabase and the Telegram Worker together, or an honest
        // unconfigured welcome. Half a configuration never gets buttons.
        return { gateway: null, chatGateway: null, configError: null, internalTeamLogin: false };
      }
      // One Supabase client for the tab: auth, messaging RPCs, and Realtime
      // share its session and its single Realtime connection. Messaging
      // goes browser -> Supabase directly; the Worker only links Telegram.
      const client = createMesUpSupabaseClient(env.supabase);
      return {
        gateway: createAuthGateway({
          auth: client.auth,
          telegramWorkerUrl: env.telegramWorkerUrl,
          teamLoginWorkerUrl: env.teamLoginWorkerUrl ?? undefined,
        }),
        chatGateway: createSupabaseChatGateway(client, {
          supabaseUrl: env.supabase.url,
          anonKey: env.supabase.anonKey,
        }),
        configError: null,
        internalTeamLogin: env.internalTeamLogin,
      };
    } catch (error) {
      return {
        gateway: null,
        chatGateway: null,
        configError: error instanceof Error ? error.message : "إعدادات الواجهة العامة غير صحيحة.",
        internalTeamLogin: false,
      };
    }
  }, []);

  if (configError) {
    return (
      <main className="standalone-state">
        <StatePanel kind="error" title="في مشكلة في إعدادات MesUp" description={configError} />
      </main>
    );
  }

  return (
    <AppShell
      theme={theme}
      onToggleTheme={() => {
        const next = theme === "light" ? "dark" : "light";
        applyTheme(next);
        setTheme(next);
      }}
    >
      <AuthFlow gateway={gateway} chatGateway={chatGateway} internalTeamLogin={internalTeamLogin} />
    </AppShell>
  );
}

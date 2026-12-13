import { useMemo, useState } from "react";
import { StatePanel } from "../components/StatePanel";
import { WelcomeScreen } from "../features/auth/WelcomeScreen";
import { parsePublicEnv } from "../lib/env";
import { applyTheme, initialTheme, type Theme } from "../lib/theme";

export function App() {
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const configError = useMemo(() => {
    try {
      parsePublicEnv(import.meta.env);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : "إعدادات الواجهة العامة غير صحيحة.";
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
    <WelcomeScreen
      theme={theme}
      onToggleTheme={() => {
        const next = theme === "light" ? "dark" : "light";
        applyTheme(next);
        setTheme(next);
      }}
    />
  );
}

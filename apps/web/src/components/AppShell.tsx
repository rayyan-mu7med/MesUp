import { APP_NAME } from "@mesup/shared";
import type { ReactNode } from "react";
import type { Theme } from "../lib/theme";
import { MesUpMark } from "./MesUpMark";

interface AppShellProps {
  theme: Theme;
  onToggleTheme: () => void;
  children: ReactNode;
}

/** The frame every MesUp screen shares: brand, theme choice, footer. */
export function AppShell({ theme, onToggleTheme, children }: AppShellProps) {
  const nextThemeLabel = theme === "light" ? "الوضع الليلي" : "الوضع النهاري";

  return (
    <div className="welcome">
      <header className="welcome__header">
        <a className="brand" href="/" aria-label={`${APP_NAME} — الرئيسية`}>
          <span className="brand__mark" aria-hidden="true">
            <MesUpMark size={44} />
          </span>
          <span lang="en" dir="ltr">
            {APP_NAME}
          </span>
        </a>
        <button className="theme-toggle" type="button" onClick={onToggleTheme}>
          {nextThemeLabel}
        </button>
      </header>

      {children}

      <footer className="welcome__footer">MesUp — مراسلة سريعة بهوية مستقلة.</footer>
    </div>
  );
}

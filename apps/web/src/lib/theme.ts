export type Theme = "light" | "dark";

export const THEME_STORAGE_KEY = "mesup-theme";

export function initialTheme(): Theme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function applyTheme(theme: Theme): void {
  document.documentElement.dataset.theme = theme;
  try {
    localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // A blocked storage API should not prevent the theme from changing now.
  }
}

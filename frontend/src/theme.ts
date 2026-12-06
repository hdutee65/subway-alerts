// Light, dark, or follow the phone. The choice is kept in this browser (localStorage);
// "system" leaves it to the phone's own setting through the prefers-color-scheme media query.
export type Theme = "system" | "light" | "dark";

const KEY = "theme";
const media = () => window.matchMedia?.("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

export function getTheme(): Theme {
  const saved = localStorage.getItem(KEY);
  return saved === "light" || saved === "dark" ? saved : "system";
}

/** True when the app is drawn dark right now, whatever the reason. */
export function isDark(): boolean {
  const theme = getTheme();
  return theme === "system" ? (media()?.matches ?? false) : theme === "dark";
}

/** Put the saved choice on the page. Call once at startup. */
export function applyTheme(): void {
  const theme = getTheme();
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  document.documentElement.style.colorScheme = theme === "system" ? "" : theme;
}

export function setTheme(theme: Theme): void {
  if (theme === "system") localStorage.removeItem(KEY);
  else localStorage.setItem(KEY, theme);
  applyTheme();
  listeners.forEach((fn) => fn());
}

/** Run `fn` whenever light/dark changes, by the user's choice here or the phone's setting. */
export function onThemeChange(fn: () => void): void {
  listeners.add(fn);
  media()?.addEventListener("change", () => getTheme() === "system" && fn());
}

import { ref } from "vue";

/** "system" follows the OS setting; the colour tokens use light-dark(), so only color-scheme changes. */
export type Theme = "system" | "light" | "dark";

const KEY = "slopmail.theme";

function stored(): Theme {
  try {
    const v = localStorage.getItem(KEY);
    if (v === "light" || v === "dark") return v;
  } catch {
    // private mode
  }
  return "system";
}

/** This device's choice (kept in localStorage, not synced). */
export const theme = ref<Theme>(stored());

/** Browser bar / install colour per scheme: tokens.css --bg. */
const BAR = { light: "#f7f2ff", dark: "#0c0a12" } as const;

function apply(t: Theme): void {
  const scheme = t === "system" ? "light dark" : t;
  document.documentElement.style.colorScheme = scheme;
  document.querySelector('meta[name="color-scheme"]')?.setAttribute("content", scheme);
  // index.html has one theme-color per prefers-color-scheme; a forced theme overrides both.
  for (const m of document.querySelectorAll('meta[name="theme-color"]')) {
    const own = m.getAttribute("media")?.includes("dark") ? BAR.dark : BAR.light;
    m.setAttribute("content", t === "system" ? own : BAR[t]);
  }
}

export function setTheme(t: Theme): void {
  theme.value = t;
  try {
    if (t === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, t);
  } catch {
    // private mode: the choice lasts until reload
  }
  apply(t);
}

/** Applies the saved choice; call before mounting the app. */
export function initTheme(): void {
  theme.value = stored();
  apply(theme.value);
}

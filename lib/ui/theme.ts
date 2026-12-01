/**
 * The light / dark / system choice. Per-browser convenience only: it lives in this browser's
 * `localStorage` (one word, never anything about a person or a client), nothing goes to the server
 * and it has nothing to do with the account. "system" is stored as nothing at all, and means
 * "no data-theme attribute", so the CSS follows prefers-color-scheme.
 *
 * The first paint is handled by the tiny script in lib/ui/theme-script.ts (it must run before the
 * page is drawn); everything here is the button's logic. The pure parts take their `root` and
 * `store` as arguments so they are tested without a browser.
 */

export const THEME_KEY = "theme";
export const THEME_ATTRIBUTE = "data-theme";
export const THEME_CHOICES = ["system", "light", "dark"] as const;
export type ThemeChoice = (typeof THEME_CHOICES)[number];

/** Anything that is not exactly "light" or "dark" (missing, old, tampered) means "system". */
export function parseTheme(value: unknown): ThemeChoice {
  return value === "light" || value === "dark" ? value : "system";
}

/** The button cycles system, light, dark, system. */
export function nextTheme(choice: ThemeChoice): ThemeChoice {
  return THEME_CHOICES[(THEME_CHOICES.indexOf(choice) + 1) % THEME_CHOICES.length];
}

/** The button's visible text, which is also its accessible name: the control and its current state. */
export const themeLabel = (choice: ThemeChoice): string => `Theme: ${choice}`;

export type ThemeRoot = {
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
};
export type ThemeStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export const themeFromRoot = (root: ThemeRoot): ThemeChoice => parseTheme(root.getAttribute(THEME_ATTRIBUTE));

export function applyTheme(choice: ThemeChoice, root: ThemeRoot): void {
  if (choice === "system") root.removeAttribute(THEME_ATTRIBUTE);
  else root.setAttribute(THEME_ATTRIBUTE, choice);
}

/** A blocked or broken storage reads as "system"; it never throws. */
export function readStoredTheme(store: ThemeStore | null): ThemeChoice {
  try {
    return parseTheme(store?.getItem(THEME_KEY));
  } catch {
    return "system";
  }
}

/** A blocked or full storage is ignored: the choice then lasts until the page is reloaded. */
export function storeTheme(choice: ThemeChoice, store: ThemeStore | null): void {
  try {
    if (choice === "system") store?.removeItem(THEME_KEY);
    else store?.setItem(THEME_KEY, choice);
  } catch {
    // Per-viewer convenience only: nothing to report.
  }
}

// ---- the browser bindings (used by components/ui/theme-toggle.tsx only) ----

const listeners = new Set<() => void>();

function browserStore(): ThemeStore | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

/** What the page shows right now: the attribute on <html> is the one source of truth. */
export const getThemeSnapshot = (): ThemeChoice => themeFromRoot(document.documentElement);

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  // Another tab changed the choice: follow it.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== THEME_KEY) return;
    applyTheme(readStoredTheme(browserStore()), document.documentElement);
    listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function setTheme(choice: ThemeChoice): void {
  applyTheme(choice, document.documentElement);
  storeTheme(choice, browserStore());
  for (const listener of listeners) listener();
}

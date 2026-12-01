"use client";

import { useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { getThemeSnapshot, nextTheme, setTheme, subscribeTheme, themeLabel, type ThemeChoice } from "@/lib/ui/theme";

const SERVER_CHOICE: ThemeChoice = "system";

/**
 * One button that cycles system, light, dark. Its text is its name and shows the current state
 * ("Theme: system"). The server and the first client render say "system"; the real choice (already
 * applied to <html> by the inline script) is read right after, so there is no hydration mismatch.
 */
export function ThemeToggle() {
  const choice = useSyncExternalStore(subscribeTheme, getThemeSnapshot, () => SERVER_CHOICE);
  return (
    <Button type="button" variant="secondary" size="sm" onClick={() => setTheme(nextTheme(choice))}>
      {themeLabel(choice)}
    </Button>
  );
}

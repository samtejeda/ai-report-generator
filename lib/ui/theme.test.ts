import { describe, expect, it } from "vitest";
import {
  applyTheme,
  nextTheme,
  parseTheme,
  readStoredTheme,
  storeTheme,
  THEME_ATTRIBUTE,
  THEME_CHOICES,
  THEME_KEY,
  themeFromRoot,
  themeLabel,
  type ThemeChoice,
  type ThemeRoot,
  type ThemeStore,
} from "@/lib/ui/theme";

function fakeRoot(initial?: string): ThemeRoot & { attrs: Map<string, string> } {
  const attrs = new Map<string, string>();
  if (initial) attrs.set(THEME_ATTRIBUTE, initial);
  return {
    attrs,
    getAttribute: (n) => attrs.get(n) ?? null,
    setAttribute: (n, v) => void attrs.set(n, v),
    removeAttribute: (n) => void attrs.delete(n),
  };
}

function fakeStore(initial?: string): ThemeStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  if (initial) data.set(THEME_KEY, initial);
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
}

const brokenStore: ThemeStore = {
  getItem() {
    throw new Error("blocked");
  },
  setItem() {
    throw new Error("blocked");
  },
  removeItem() {
    throw new Error("blocked");
  },
};

describe("the theme choice", () => {
  it("has exactly three states and defaults to system", () => {
    expect(THEME_CHOICES).toEqual(["system", "light", "dark"]);
    expect(parseTheme(undefined)).toBe("system");
    expect(parseTheme(null)).toBe("system");
  });

  it("accepts only 'light' and 'dark' as stored values; anything else is system", () => {
    expect(parseTheme("light")).toBe("light");
    expect(parseTheme("dark")).toBe("dark");
    for (const junk of ["system", "Dark", " dark", "", "auto", "<script>", 1, {}, ["dark"]]) expect(parseTheme(junk)).toBe("system");
  });

  it("cycles system, light, dark and back to system", () => {
    expect(nextTheme("system")).toBe("light");
    expect(nextTheme("light")).toBe("dark");
    expect(nextTheme("dark")).toBe("system");
    let c: ThemeChoice = "system";
    for (let i = 0; i < 3; i++) c = nextTheme(c);
    expect(c).toBe("system");
  });

  it("labels the button with the control and its current state", () => {
    expect(themeLabel("system")).toBe("Theme: system");
    expect(themeLabel("light")).toBe("Theme: light");
    expect(themeLabel("dark")).toBe("Theme: dark");
  });
});

describe("applying the choice to <html>", () => {
  it("sets data-theme for light and dark and removes it for system", () => {
    const root = fakeRoot();
    applyTheme("dark", root);
    expect(root.attrs.get("data-theme")).toBe("dark");
    applyTheme("light", root);
    expect(root.attrs.get("data-theme")).toBe("light");
    applyTheme("system", root);
    expect(root.attrs.has("data-theme")).toBe(false);
  });

  it("reads the current state back from the attribute", () => {
    expect(themeFromRoot(fakeRoot())).toBe("system");
    expect(themeFromRoot(fakeRoot("light"))).toBe("light");
    expect(themeFromRoot(fakeRoot("dark"))).toBe("dark");
    expect(themeFromRoot(fakeRoot("odd"))).toBe("system");
  });
});

describe("remembering the choice in this browser", () => {
  it("stores light and dark, and stores system as nothing", () => {
    const store = fakeStore();
    storeTheme("dark", store);
    expect(store.data.get(THEME_KEY)).toBe("dark");
    storeTheme("light", store);
    expect(store.data.get(THEME_KEY)).toBe("light");
    storeTheme("system", store);
    expect(store.data.has(THEME_KEY)).toBe(false);
  });

  it("stores one word under one key and nothing else", () => {
    const store = fakeStore();
    storeTheme("dark", store);
    expect([...store.data.entries()]).toEqual([["theme", "dark"]]);
  });

  it("reads it back, and reads nothing or junk as system", () => {
    expect(readStoredTheme(fakeStore("dark"))).toBe("dark");
    expect(readStoredTheme(fakeStore("light"))).toBe("light");
    expect(readStoredTheme(fakeStore())).toBe("system");
    expect(readStoredTheme(fakeStore("whatever"))).toBe("system");
    expect(readStoredTheme(null)).toBe("system");
  });

  it("never throws when storage is blocked (the choice just lasts until reload)", () => {
    expect(() => storeTheme("dark", brokenStore)).not.toThrow();
    expect(() => storeTheme("system", brokenStore)).not.toThrow();
    expect(readStoredTheme(brokenStore)).toBe("system");
    expect(() => storeTheme("dark", null)).not.toThrow();
  });
});

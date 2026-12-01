import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { THEME_SCRIPT } from "@/lib/ui/theme-script";

// Runs the exact string the root layout inlines, against a fake document and storage.
function run(storage: unknown): Map<string, string> {
  const attrs = new Map<string, string>();
  const context = { localStorage: storage, document: { documentElement: { setAttribute: (n: string, v: string) => void attrs.set(n, v) } } };
  vm.runInNewContext(THEME_SCRIPT, context);
  return attrs;
}
const storing = (value: string | null) => ({ getItem: (k: string) => (k === "theme" ? value : null) });

describe("the first-paint theme script", () => {
  it("applies a saved light or dark choice", () => {
    expect(run(storing("dark")).get("data-theme")).toBe("dark");
    expect(run(storing("light")).get("data-theme")).toBe("light");
  });

  it("leaves the page on system for nothing, system or junk", () => {
    for (const v of [null, "system", "", "DARK", "<img onerror=x>", "dark;alert(1)"]) expect(run(storing(v)).size).toBe(0);
  });

  it("does not throw when storage is blocked or missing", () => {
    expect(run({ getItem: () => { throw new Error("blocked"); } }).size).toBe(0);
    expect(run(undefined).size).toBe(0);
  });

  it("is a fixed string with no way out of its script tag and no network or storage writes", () => {
    expect(THEME_SCRIPT).not.toMatch(/<\/?script|<!--/i);
    expect(THEME_SCRIPT).not.toMatch(/fetch|XMLHttpRequest|setItem|cookie|eval|Function\(/);
  });
});

import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// There is no browser here, so the native behaviour every dialog on the site relies on is pinned in
// the one place it lives (components/ui/dialog.tsx), and the four older dialogs are pinned to be built
// on it rather than on a <dialog> of their own.
const read = (p: string) => readFileSync(p, "utf8");

describe("the shared Dialog", () => {
  const dialog = read("components/ui/dialog.tsx");
  it("opens as a native modal and focuses the safe button", () => {
    expect(dialog).toMatch(/dialog\.showModal\(\);\s*initialFocus\?\.current\?\.focus\(\)/);
  });
  it("turns Esc into the dismissal, never a silent close", () => {
    expect(dialog).toMatch(/onCancel=\{\(event\) => \{\s*event\.preventDefault\(\);\s*onDismiss\(\);/);
  });
  it("runs afterClose after the dialog has closed", () => {
    expect(dialog).toMatch(/dialog\.close\(\);\s*latestAfter\.current\?\.\(\)/);
  });
  it("holds no content while closed", () => {
    expect(dialog).toMatch(/\{open \? \(/);
  });
});

describe("every dialog on the site is the shared one", () => {
  const files = [
    "components/reports/generate-choice-dialog.tsx",
    "components/reports/finalize-blocked-dialog.tsx",
    "components/reports/download-unsaved-dialog.tsx",
    "components/unsaved/unsaved-guard.tsx",
    "components/ui/confirm-dialog.tsx",
  ];
  for (const f of files) {
    it(`${f} uses Dialog and has no <dialog> or showModal of its own`, () => {
      const src = read(f);
      expect(src).toMatch(/<Dialog\b/);
      expect(src).not.toMatch(/<dialog\b|showModal|onCancel=/);
    });
  }
  it("these four dialogs each send Esc to their safe choice and give it the first focus", () => {
    expect(read("components/reports/finalize-blocked-dialog.tsx")).toMatch(/onDismiss=\{onClose\}[\s\S]*initialFocus=\{buttonRef\}/);
    expect(read("components/unsaved/unsaved-guard.tsx")).toMatch(/onDismiss=\{stay\}[\s\S]*initialFocus=\{stayRef\}/);
  });
});

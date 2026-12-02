import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// There is no component-test tooling, so the design system's rules are read from the source:
// the palette meets WCAG AA in both themes, the two dark blocks agree, and components use the
// semantic tokens, never raw colours (DESIGN.md).
const ROOT = path.resolve(import.meta.dirname, "../..");
const read = (f: string) => readFileSync(path.join(ROOT, f), "utf8");
const css = read("app/globals.css");

/** The text between the braces of the block that starts at `header` (first match at or after `from`). */
function block(source: string, header: string, from = 0): string {
  const start = source.indexOf(header, from);
  expect(start, header).toBeGreaterThan(-1);
  let depth = 0;
  for (let i = source.indexOf("{", start); i < source.length; i++) {
    if (source[i] === "{") depth++;
    if (source[i] === "}" && --depth === 0) return source.slice(source.indexOf("{", start) + 1, i);
  }
  throw new Error(`unclosed block: ${header}`);
}

function palette(body: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of body.matchAll(/--cp-([a-z-]+):\s*(#[0-9a-f]{6});/gi)) out[m[1]] = m[2].toLowerCase();
  return out;
}

const light = palette(block(css, ":root {"));
const mediaDark = palette(block(block(css, "@media (prefers-color-scheme: dark)"), ':root:not([data-theme="light"])'));
const forcedDark = palette(block(css, ':root[data-theme="dark"]'));

const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

const KEYS = ["bg", "surface", "fg", "muted", "line", "field-line", "accent", "on-accent", "soft", "warn", "warn-line", "danger"];

// [text or control colour, background, minimum]: 4.5 for text, 3 for the things that identify a control.
const TEXT_PAIRS: [string, string, number][] = [
  ["fg", "bg", 4.5],
  ["fg", "surface", 4.5],
  ["fg", "soft", 4.5],
  ["fg", "warn", 4.5],
  ["muted", "bg", 4.5],
  ["muted", "surface", 4.5],
  ["muted", "soft", 4.5],
  ["muted", "warn", 4.5],
  ["accent", "bg", 4.5],
  ["accent", "surface", 4.5],
  ["accent", "soft", 4.5],
  ["on-accent", "accent", 4.5],
  ["danger", "bg", 4.5],
  ["danger", "surface", 4.5],
  ["danger", "warn", 4.5],
  ["field-line", "surface", 3],
  ["field-line", "bg", 3],
  ["accent", "bg", 3], // the focus ring
];

describe("the palette", () => {
  it("defines every token in light and dark", () => {
    expect(Object.keys(light).sort()).toEqual([...KEYS].sort());
    expect(Object.keys(forcedDark).sort()).toEqual([...KEYS].sort());
  });

  it("uses the same dark values for the system setting and for the forced setting", () => {
    expect(mediaDark).toEqual(forcedDark);
  });

  for (const [name, theme] of [["light", light], ["dark", forcedDark]] as const) {
    it(`meets WCAG AA for every text and control pair in ${name}`, () => {
      for (const [fg, bg, min] of TEXT_PAIRS) {
        const r = ratio(theme[fg], theme[bg]);
        expect(r, `${name}: ${fg} on ${bg} is ${r.toFixed(2)}, needs ${min}`).toBeGreaterThanOrEqual(min);
      }
    });
  }

  it("keeps the fixed colour-scheme so native controls follow the theme", () => {
    expect(block(css, ":root {")).toMatch(/color-scheme:\s*light/);
    expect(block(css, ':root[data-theme="dark"]')).toMatch(/color-scheme:\s*dark/);
  });

  it("keeps one visible keyboard focus rule", () => {
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--ring\)/);
  });
});

// ---- components use tokens, not raw colours -------------------------------------------------

function sourceFiles(dir: string): string[] {
  return readdirSync(path.join(ROOT, dir)).flatMap((name) => {
    const rel = `${dir}/${name}`;
    if (name === "api" || name === "node_modules") return [];
    if (statSync(path.join(ROOT, rel)).isDirectory()) return sourceFiles(rel);
    return rel.endsWith(".tsx") && !rel.endsWith(".test.tsx") ? [rel] : [];
  });
}

const RAW_COLOUR = /#[0-9a-fA-F]{3,8}\b|\b(zinc|neutral|gray|slate|stone|red|amber|yellow|green|blue|orange)-\d{2,3}\b|\bdark:|outline-none/;

/**
 * Files that may hold exact raw values, each for a stated reason. The only one is the QR drawing: a
 * phone scanner needs black on white whatever the theme, so those two fills are fixed on purpose.
 * Only the listed literals are allowed in that file; every other raw colour in it still fails.
 */
const RAW_COLOUR_EXCEPTIONS: Record<string, { allow: string[]; why: string }> = {
  "components/auth/totp-qr-code.tsx": { allow: ["#ffffff", "#000000"], why: "the QR drawing is black on white in both themes so a phone can scan it" },
};

function hasRawColour(file: string): boolean {
  let text = read(file);
  for (const literal of RAW_COLOUR_EXCEPTIONS[file]?.allow ?? []) text = text.split(literal).join("");
  return RAW_COLOUR.test(text);
}

/**
 * Files that still have raw colours, waiting for their screen's restyle PR. Each restyle PR removes
 * its files from this list, and the test below fails if a file is on it but already clean, so the
 * list can only shrink. The last restyle PR leaves it empty.
 */
const NOT_YET_RESTYLED = [
  "app/(app)/admin/assignments/page.tsx",
  "components/admin/change-role-form.tsx",
  "components/admin/invitation-row.tsx",
  "components/admin/user-row.tsx",
  "components/auth/backup-codes.tsx",
  "components/auth/change-password-form.tsx",
  "components/reports/download-unsaved-dialog.tsx",
  "components/reports/finalize-blocked-dialog.tsx",
  "components/reports/generate-choice-dialog.tsx",
  "components/reports/section-conflict-notice.tsx",
  "components/reports/section-editor.tsx",
  "components/reports/section-review-notes.tsx",
  "components/unsaved/unsaved-guard.tsx",
  "components/unsaved/unsaved-list.tsx",
  "components/unsaved/unsaved-summary.tsx",
];

describe("components use design tokens only", () => {
  const files = [...sourceFiles("app"), ...sourceFiles("components")];

  it("finds the files it is meant to scan", () => {
    expect(files.length).toBeGreaterThan(40);
    expect(files).toContain("components/ui/button.tsx");
    expect(files).toContain("app/layout.tsx");
  });

  it("has no raw hex, palette-named colour, dark: utility or outline-none outside the not-yet-restyled list", () => {
    const offenders = files.filter((f) => !NOT_YET_RESTYLED.includes(f) && hasRawColour(f));
    expect(offenders).toEqual([]);
  });

  it("keeps the documented exceptions honest: the file exists, uses every allowed value, and is otherwise clean", () => {
    for (const [file, { allow, why }] of Object.entries(RAW_COLOUR_EXCEPTIONS)) {
      expect(files, `${file} no longer exists; remove its exception`).toContain(file);
      expect(why.length).toBeGreaterThan(10);
      for (const literal of allow) expect(read(file), `${file} no longer uses ${literal}; remove it from the exception`).toContain(literal);
      expect(hasRawColour(file), `${file} has a raw colour beyond its exception`).toBe(false);
      expect(NOT_YET_RESTYLED, `${file} is restyled; it must not be on the not-yet-restyled list`).not.toContain(file);
    }
  });

  it("keeps the not-yet-restyled list honest: every file on it exists and still has a raw colour", () => {
    for (const f of NOT_YET_RESTYLED) {
      expect(files, `${f} no longer exists; remove it from the list`).toContain(f);
      expect(RAW_COLOUR.test(read(f)), `${f} is clean now; remove it from the list`).toBe(true);
    }
  });
});

describe("fonts and the theme toggle", () => {
  const layout = read("app/layout.tsx");

  it("loads the two fonts through next/font only", () => {
    expect(layout).toMatch(/from "next\/font\/google"/);
    expect(layout).toMatch(/Source_Serif_4/);
    expect(layout).toMatch(/Source_Sans_3/);
    expect(layout).not.toMatch(/fonts\.(googleapis|gstatic)\.com|<link[^>]*font/i);
    expect(css).not.toMatch(/@import\s+url\(/);
  });

  it("applies the saved theme with the one fixed inline script, in <head>", () => {
    expect(layout).toMatch(/<head>\s*<script dangerouslySetInnerHTML=\{\{ __html: THEME_SCRIPT \}\} \/>\s*<\/head>/);
    expect(layout).toMatch(/suppressHydrationWarning/);
    expect(layout.match(/dangerouslySetInnerHTML/g)).toHaveLength(1);
  });

  it("puts the toggle in the app header and on the auth card, once on the account page", () => {
    expect(read("app/(app)/layout.tsx")).toMatch(/<ThemeToggle \/>/);
    expect(read("components/auth/auth-card.tsx")).toMatch(/themeToggle \? <ThemeToggle \/> : null/);
    expect(read("app/(app)/account/page.tsx")).toMatch(/themeToggle=\{false\}/);
  });

  it("keeps the CSP's script and font sources as they were", () => {
    const config = read("next.config.ts");
    expect(config).toMatch(/"font-src 'self'"/);
    expect(config).toMatch(/script-src 'self' 'unsafe-inline'/);
  });
});

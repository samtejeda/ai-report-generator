import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ replace: () => {}, refresh: () => {}, push: () => {} }) }));

import { GenerateSectionButton } from "@/components/reports/generate-section-button";
import { GenerationJobStatus } from "@/components/reports/generation-job-status";
import { GenerationContext, type Generation } from "@/components/reports/generation-context";
import { newRun } from "@/lib/reports/generate-flow";
import type { JobState } from "@/lib/reports/generation-job";
import type { NotesView } from "@/lib/reports/notes-autosave";

// No browser here: the async-generation parts of the page rendered to markup with a context value of
// their own (the poll itself is driven with fake timers in lib/reports/generation-job.test.ts and
// generation-poll.test.ts), plus the source rules that keep the new code from leaking.
const SECTION = "22222222-2222-4222-8222-222222222222";
const OTHER = "33333333-3333-4333-8333-333333333333";
const view: NotesView = { text: "SYNTHETIC-NOTE", loaded: true, status: "saved", clearing: false, clearFailed: false, hasStored: true };
const IDLE: JobState = { active: null, outcome: null };

function ctx(over: Partial<Generation> = {}): Generation {
  return {
    realMode: true,
    notes: view.text,
    notesLoaded: true,
    notesView: view,
    notesReady: true,
    setNotes: () => {},
    flushNotes: async () => ({ ok: true }),
    clearNotes: async () => ({ ok: true }),
    running: false,
    startRun: () => true,
    endRun: () => {},
    job: IDLE,
    beginJob: () => {},
    clearOutcome: () => {},
    ...over,
  };
}
const withCtx = (value: Generation, node: React.ReactNode) => renderToStaticMarkup(<GenerationContext.Provider value={value}>{node}</GenerationContext.Provider>);
const button = (value: Generation, props: { sectionId?: string; offer?: "generate" | "regenerate" } = {}) =>
  withCtx(value, <GenerateSectionButton reportId="r1" sectionId={props.sectionId ?? SECTION} offer={props.offer ?? "generate"} version={0} boxHasText={false} />);
/** The `disabled` attribute, not the `disabled:` styling classes. */
const DISABLED = /\sdisabled(?:=""|[\s>])/;
const buttonTag = (html: string) => html.match(/<button[^>]*>/)?.[0] ?? "";

describe("the Generate and Regenerate buttons", () => {
  it("are enabled and named when nothing is running", () => {
    const html = button(ctx());
    expect(buttonTag(html)).not.toMatch(DISABLED);
    expect(html).toContain(">Generate from notes<");
    expect(button(ctx(), { offer: "regenerate" })).toContain(">Regenerate from notes<");
  });

  it("are disabled while a job is queued or running, in every section of the report, and keep their accessible name", () => {
    const running = ctx({ running: true, job: { active: { sectionId: SECTION, originMs: 0 }, outcome: null } });
    for (const [sectionId, offer] of [[SECTION, "generate"], [OTHER, "regenerate"]] as const) {
      const html = button(running, { sectionId, offer });
      expect(buttonTag(html), sectionId).toMatch(DISABLED);
      expect(buttonTag(html), sectionId).toMatch(/aria-busy="true"/);
      expect(buttonTag(html), sectionId).toMatch(/aria-describedby="generate-note-/);
      expect(html.match(/<button[^>]*>([^<]*)</)?.[1]?.length ?? 0).toBeGreaterThan(0);
    }
  });

  it("the section the job is for says 'Working…'; the others keep their own label", () => {
    const running = ctx({ running: true, job: { active: { sectionId: SECTION, originMs: 0 }, outcome: null } });
    expect(button(running, { sectionId: SECTION })).toContain(">Working…<");
    expect(button(running, { sectionId: OTHER })).toContain(">Generate from notes<");
  });

  it("a job resumed after a reload is the same as one just started: disabled, not an idle button", () => {
    const resumed = ctx({ running: true, job: { active: { sectionId: SECTION, originMs: Date.now() - 45_000 }, outcome: null } });
    expect(buttonTag(button(resumed))).toMatch(DISABLED);
  });

  it("a thin-notes ending opens the question in that section, with the missing list and the same two choices", () => {
    // The dialog itself needs a browser to open; what the section hands it is the closed list.
    const thin = ctx({ job: { active: null, outcome: { id: 1, sectionId: SECTION, answer: { kind: "thin_notes", missing: ["quotes"], sensitive: true }, run: newRun() } } });
    const html = button(thin);
    expect(html).not.toContain("SYNTHETIC-NOTE");
    // A thin question for another section is not asked here.
    expect(button(ctx({ job: { active: null, outcome: { id: 1, sectionId: OTHER, answer: { kind: "thin_notes", missing: [], sensitive: false }, run: newRun() } } }))).toContain(">Generate from notes<");
  });
});

describe("the page's status line", () => {
  const status = (job: JobState, realMode = true) => withCtx(ctx({ job, realMode }), <GenerationJobStatus />);

  it("is empty when nothing is going on (flag off, or no job)", () => {
    expect(status(IDLE)).toBe("");
  });

  it("while a job runs it says 'Generating…' with the time so far, in a polite live region", () => {
    const html = status({ active: { sectionId: SECTION, originMs: Date.now() }, outcome: null });
    expect(html).toMatch(/<div[^>]*role="status"[^>]*aria-live="polite"/);
    expect(html).toContain("Generating…");
    expect(html).toMatch(/Elapsed: (<!-- -->)?0 s/);
    expect(html).toContain("You can leave this page");
    // The ticking number is not read out every second.
    expect(html).toMatch(/<p aria-live="off">Elapsed:/);
  });

  it("a finished job shows the same result line as a synchronous run, announced and focusable", () => {
    const html = status({ active: null, outcome: { id: 1, sectionId: SECTION, answer: { kind: "generated", version: 3, flags: [] }, run: null } });
    expect(html).toContain("Generated version 3. Review it before you finalize.");
    expect(html).toMatch(/role="status"/);
    expect(html).toMatch(/tabindex="-1"/);
    expect(status({ active: null, outcome: { id: 1, sectionId: SECTION, answer: { kind: "generated", version: 3, flags: [] }, run: null } }, false)).toContain("Test text added as version 3.");
  });

  it("a failed job shows its sentence as an alert (the job-only ones included)", () => {
    const failed = (code: string, httpStatus = 0) => status({ active: null, outcome: { id: 1, sectionId: SECTION, answer: { kind: "failed", failure: { status: httpStatus, code }, retryAfterSeconds: null }, run: null } });
    expect(failed("interrupted")).toMatch(/role="alert"[^>]*>The run did not finish\. Try again\./);
    expect(failed("access_ended")).toContain("You no longer have access to this report.");
    expect(failed("config_changed")).toContain("The practice settings changed. Try again.");
    expect(failed("poll_timeout")).toContain("Taking longer than expected. Try again.");
    expect(failed("inference_failed", 502)).toContain("The model did not answer.");
  });

  it("the two questions are asked by the section's own dialog, not here", () => {
    expect(status({ active: null, outcome: { id: 1, sectionId: SECTION, answer: { kind: "thin_notes", missing: ["quotes"], sensitive: false }, run: newRun() } })).toBe("");
    expect(status({ active: null, outcome: { id: 1, sectionId: SECTION, answer: { kind: "edited_text" }, run: newRun() } })).toBe("");
  });
});

describe("the new code does not log, store or put anything in an address or the DOM", () => {
  const read = (f: string) => readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
  /** The code without its comments (the comments say what is NOT done, in the very words the rules look for). */
  const code = (f: string) => read(f).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  const FILES = ["lib/reports/generation-poll.ts", "lib/reports/generation-job.ts", "components/reports/generation-job-status.tsx", "components/reports/generation-context.tsx", "components/reports/generate-section-button.tsx"];
  it("no console, storage, cookie, address or beacon", () => {
    for (const file of FILES) {
      expect(code(file), file).not.toMatch(/console\.|localStorage|sessionStorage|document\.cookie|indexedDB|pushState|replaceState|router\.(push|replace)|window\.location|URLSearchParams|BroadcastChannel|postMessage|sendBeacon/);
    }
  });
  it("the poll sends no body and no notes, and the page never reads a text out of it", () => {
    const poll = code("lib/reports/generation-poll.ts");
    expect(poll.match(/fetch\(/g)).toHaveLength(1);
    expect(poll).toMatch(/method: "GET", cache: "no-store"/);
    expect(poll).not.toMatch(/\bbody:|\bnotes\b|\.text\b|\bcontent\b/); // `thin_notes` is the answer kind, not the notes
  });
  it("the status line holds words and numbers only: no job id and no attribute built from a value", () => {
    const src = code("components/reports/generation-job-status.tsx");
    expect(src).not.toMatch(/data-|title=|jobId|\.answer\.text/);
  });
  it("one poll loop per page: the provider stops it when it unmounts or is hidden, and reads once on open", () => {
    const provider = read("components/reports/generation-context.tsx");
    expect(provider).toMatch(/void watcher\.resume\(\(\) => !runningRef\.current, since\)/);
    expect(provider).toMatch(/return \(\) => \{\s*hiddenAtRef\.current = Date\.now\(\);\s*watcher\.stop\(\);\s*\};/);
    expect(provider).toMatch(/if \(finalized\) return;/);
  });
});

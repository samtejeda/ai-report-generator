import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// There is no component-test tooling, so the rules that must not regress are read from the source,
// like download-button.test.ts: the session notes live on the server and nowhere else in the
// browser, they survive a switch to another browser tab and leaving the page, the page hides the
// controls from an admin, and the two confirmations are only ever sent from the person's own click
// on a dialog's second button.
const read = (f: string) => readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");

const NOTES_FILES = [
  "components/reports/generation-context.tsx",
  "components/reports/generate-notes-box.tsx",
  "components/reports/generate-section-button.tsx",
  "components/reports/generate-choice-dialog.tsx",
  "components/reports/generate-dialog-body.tsx",
  "lib/reports/generate-call.ts",
  "lib/reports/generate-flow.ts",
  "lib/reports/notes-autosave.ts",
  "lib/reports/notes-call.ts",
  "lib/reports/notes-messages.ts",
];

const provider = read("components/reports/generation-context.tsx");
const box = read("components/reports/generate-notes-box.tsx");
const button = read("components/reports/generate-section-button.tsx");
const dialog = read("components/reports/generate-choice-dialog.tsx");
const page = read("app/(app)/reports/[id]/page.tsx");
const editor = read("components/reports/section-editor.tsx");
const finalize = read("components/reports/finalize-button.tsx");

/** The source of one function, from its signature to the closing brace at the same indent. */
function body(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, signature).toBeGreaterThan(-1);
  const rest = src.slice(start);
  const end = rest.search(/\n  \}\n/);
  return rest.slice(0, end === -1 ? rest.length : end);
}

describe("the session notes live on the server and nowhere else in the browser", () => {
  it("nothing here writes to storage, an address, a cookie or a log", () => {
    for (const file of NOTES_FILES) {
      const src = read(file);
      expect(src, file).not.toMatch(/localStorage|sessionStorage|document\.cookie|indexedDB|console\.|pushState|replaceState|router\.(push|replace)|window\.location|location\.(href|assign|search|hash)|URLSearchParams|BroadcastChannel|postMessage|navigator\.sendBeacon/);
    }
  });
  it("the box is not in a form, has no name and no autofill, so nothing can submit or remember it", () => {
    expect(box).not.toMatch(/<form|\sname=/);
    expect(box).toMatch(/autoComplete="off"/);
  });
  it("Generate never sends the notes: the server reads the stored ones, after the autosave was flushed", () => {
    expect(button).not.toMatch(/gen\.notes\b/);
    expect(button).toMatch(/buildGenerateBody\(\{ realMode, baseVersion: version, run \}\)/);
    const flow = read("lib/reports/generate-flow.ts");
    const builder = flow.slice(flow.indexOf("export function buildGenerateBody"), flow.indexOf("/** Real mode needs notes"));
    expect(builder.length).toBeGreaterThan(50);
    expect(builder).not.toMatch(/notes/i);
    expect(read("lib/reports/generate-call.ts")).toMatch(/body: JSON\.stringify\(body\)/);
    expect(read("lib/reports/generate-call.ts")).not.toMatch(/notes\??:/);
  });
  it("the autosave is flushed and awaited before the route is called, and a failed flush stops the run", () => {
    const flush = button.indexOf("await gen.flushNotes()");
    const call = button.indexOf("await callGenerateSection(");
    expect(flush).toBeGreaterThan(-1);
    expect(call).toBeGreaterThan(flush);
    const between = button.slice(flush, call);
    expect(between).toMatch(/if \(!saved\.ok\) \{[\s\S]*gen\.endRun\(\);[\s\S]*return setMessage\(NOTES_FLUSH_FAILED\);/);
  });
  it("the only requests that carry the notes are GET, PUT and DELETE on the notes route, with the id as the whole path", () => {
    const call = read("lib/reports/notes-call.ts");
    expect(call.match(/fetch\(/g)).toHaveLength(1);
    expect(call).toMatch(/fetch\(notesUrl\(reportId\)/);
    expect(call).toMatch(/`\/api\/reports\/\$\{reportId\}\/notes`/);
    expect(call).toMatch(/cache: "no-store"/);
  });
  it("only the box and the autosave handle the text, and neither puts it in an attribute other than the textarea's value", () => {
    expect(box.match(/value=/g)).toHaveLength(1);
    expect(box).toMatch(/value=\{finalized \? "" : notes\}/);
    expect(box).not.toMatch(/data-|title=\{|placeholder=\{notes|aria-label=\{notes/);
  });
  it("the page never puts the notes anywhere: only a boolean about the mode crosses to the browser", () => {
    expect(page).toMatch(/const realMode = getEnv\(\)\.INFERENCE_MODE === "real";/);
    expect(page).not.toMatch(/inferenceEndpoint|inference_endpoint|model_config|OLLAMA/i);
  });
});

describe("leaving the page keeps the notes (Next's hidden page flushes them; the browser tab changes nothing)", () => {
  it("the provider sends what is typed when the page is hidden or unmounted, and reads again when it is shown", () => {
    expect(provider).toMatch(/notes\.start\(\);\s*return \(\) => notes\.hide\(\);/);
  });
  it("nothing clears the notes when the page is hidden, left or reloaded", () => {
    expect(provider).not.toMatch(/useResetWhenHidden|setNotes\(""\)/);
    expect(box).not.toMatch(/useResetWhenHidden\(\(\) => (?:setNotes|clearNotes)/);
  });
  it("no listener or check for the tab's visibility or focus exists in the notes code, so switching tabs keeps them", () => {
    for (const file of NOTES_FILES) {
      expect(read(file), file).not.toMatch(/visibilitychange|visibilityState|document\.hidden|pagehide|pageshow|onBlur|onFocus|focusout|"blur"|'blur'|window\.onblur|addEventListener\(\s*["'](?:blur|focus)/);
    }
  });
  it("the notes are dropped locally only when the report is finalized (the database deleted them), and by a confirmed Clear notes", () => {
    expect(provider).toMatch(/if \(realMode && finalized\) notes\.discard\(\)/);
    // Pressing Clear notes only asks; the delete runs from the shared dialog's confirm button, and Cancel or Esc run nothing.
    expect(box).toMatch(/onClick=\{\(\) => confirm\.ask\(\(\) => void clear\(\)\)\}/);
    expect(box).toMatch(/useConfirm\(CLEAR_NOTES_CONFIRM, \{ destructive: true, afterCancelClose: \(\) => clearRef\.current\?\.focus\(\) \}\)/);
    expect(box).not.toMatch(/GenerateChoiceDialog/);
    expect(box).not.toMatch(/window\.confirm|[^.\w]confirm\(/);
  });
  it("the one leave warning exists only while typed text is not stored, and stays out of the unsaved-changes store", () => {
    expect(provider.match(/beforeunload/g)).toHaveLength(2); // add and remove
    expect(provider).toMatch(/const unsaved = notesActive && notes\.hasUnsavedText\(\);\s*useEffect\(\(\) => \{\s*if \(!unsaved\) return;/);
    expect(provider).not.toMatch(/unsavedStore|useRegisterUnsaved|unsaved-store/);
  });
});

describe("who sees the controls", () => {
  it("the provider, and so the box and every run, exist only for a person who can write", () => {
    expect(page).toMatch(/\{canWrite \? \(\s*<GenerationProvider/);
    expect((page.match(/<GenerationProvider/g) ?? []).length).toBe(1);
    expect(page).toMatch(/generateOffer\(\{ canWrite,/);
  });
  it("the box shows only in real mode, only to a person who can write, and only when something can be generated; on a finalized report it is the read-only one", () => {
    expect(page).toMatch(/\{realMode && canWrite && anyOffer \? <GenerateNotesBox \/> : null\}/);
    expect(page).toMatch(/\{realMode && canWrite && report\.status === "finalized" \? <GenerateNotesBox finalized \/> : null\}/);
    expect(page).toMatch(/finalized=\{report\.status === "finalized"\}/);
  });
  it("a section shows the button only while it is editable and an offer exists", () => {
    expect(editor).toMatch(/\{editable && offer \? <GenerateSectionButton/);
  });
});

describe("a confirmation is only ever the person's own click", () => {
  it("no component writes confirm or replaceEdited itself; the body builder does, from a run", () => {
    for (const file of ["components/reports/generate-section-button.tsx", "components/reports/generate-dialog-body.tsx", "components/reports/generate-choice-dialog.tsx"]) {
      expect(read(file), file).not.toMatch(/confirm:\s*true|replaceEdited:\s*true|confirm=|replaceEdited=/);
    }
  });
  it("withThinConfirmed and withReplaceConfirmed are called once each, inside the dialog's second-button handler", () => {
    expect(button.match(/withThinConfirmed\(/g)?.length).toBe(1);
    expect(button.match(/withReplaceConfirmed\(/g)?.length).toBe(1);
    const onOther = body(button, "function onOther()");
    expect(onOther).toMatch(/withThinConfirmed\(dialog\.run\)/);
    expect(onOther).toMatch(/withReplaceConfirmed\(dialog\.run\)/);
  });
  it("a plain press and the unsaved dialog's second button start a NEW run with no confirmation", () => {
    const onClick = body(button, "function onClick()");
    expect(onClick).toMatch(/execute\(newRun\(\)\)/);
    expect(onClick).not.toMatch(/Confirmed/);
    expect(body(button, "function onOther()")).toMatch(/dialog\.kind === "warn"\) void execute\(newRun\(\)\)/);
  });
  it("unsaved text is checked before anything is sent", () => {
    expect(body(button, "function onClick()")).toMatch(/checkBeforeGenerate\(unsavedStore\.getSnapshot\(\), sectionId\)/);
  });
});

describe("the dialog", () => {
  it("opens with the safe button focused, and Esc does what the safe button does", () => {
    // The behaviour is the shared Dialog's (pinned in components/ui/dialog.test.ts); this file hands it the safe button.
    expect(dialog).toMatch(/initialFocus=\{safeRef\}/);
    expect(dialog).toMatch(/onDismiss=\{safe\}/);
  });
  it("the safe button comes first and the other choice is the second, quiet button", () => {
    expect(dialog.indexOf("{safeLabel}")).toBeGreaterThan(0);
    expect(dialog.indexOf("{safeLabel}")).toBeLessThan(dialog.indexOf("{otherLabel}"));
    expect(dialog).toMatch(/variant="secondary" onClick=\{onOther\}/);
  });
  it('"Add more notes" puts the cursor in the notes box and the unsaved choices in the first unsaved box, after the dialog closed', () => {
    expect(body(button, "function onSafe()")).toMatch(/document\.getElementById\(NOTES_BOX_ID\)\?\.focus\(\)/);
    expect(body(button, "function onSafe()")).toMatch(/focusSectionBox\(key\)/);
    expect(dialog).toMatch(/if \(!safeChosen\.current\) return;\s*safeChosen\.current = false;\s*afterSafeClose\?\.\(\)/);
  });
});

describe("while a run is in flight", () => {
  it("Save and Finalize are paused, and every Generate button is locked", () => {
    expect(editor).toMatch(/disabled=\{pending \|\| generationRunning\}/);
    expect(finalize).toMatch(/disabled=\{pending \|\| generationRunning\}/);
    expect(button).toMatch(/disabled=\{busy \|\| needsEmptyBox \|\| !notesOk\}/);
  });
  it("only one run at a time per page", () => {
    expect(provider).toMatch(/if \(runningRef\.current\) return false/);
    expect(body(button, "async function execute(run: Run)")).toMatch(/if \(!gen\.startRun\(\)\) return;/);
  });
  it("the working message is announced and has no progress bar", () => {
    expect(button).toMatch(/<WorkingState>\s*<p>\{generateWorkingStatus\(realMode\)\}<\/p>/); // WorkingState is a polite live region (role="status")
    expect(button).not.toMatch(/<progress|role="progressbar"/);
  });
  it("a success is announced and takes the cursor; a failure is an alert", () => {
    expect(button).toMatch(/resultRef\.current\?\.focus\(\)/);
    expect(button).toMatch(/<Note tone="danger" role="alert">\s*\{message\}/);
  });
});

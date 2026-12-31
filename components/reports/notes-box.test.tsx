import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GenerateNotesBox } from "@/components/reports/generate-notes-box";
import { GenerationContext, type Generation } from "@/components/reports/generation-context";
import { NotesAutosave, type NotesView } from "@/lib/reports/notes-autosave";
import { createNotesPorts } from "@/lib/reports/notes-call";

// There is no browser here, so the box is rendered to markup with a value of its own, and the real
// autosave is driven against a fake fetch while every kind of browser storage throws if touched.
const SECRET = "SYNTHETIC-CLIENT-NOTE-7f3a quote \"and\" <b>markup</b> & more";
const REPORT = "3f2b8c1e-4d5a-4b6c-8d7e-9a0b1c2d3e4f";

const view = (over: Partial<NotesView> = {}): NotesView => ({ text: SECRET, loaded: true, status: "saved", clearing: false, clearFailed: false, hasStored: true, ...over });

function render(v: NotesView, extra: Partial<Generation> = {}, props: { finalized?: boolean } = {}): string {
  const value: Generation = {
    realMode: true,
    notes: v.text,
    notesLoaded: v.loaded,
    notesView: v,
    notesReady: v.loaded && v.text.trim().length > 0,
    setNotes: () => {},
    flushNotes: async () => ({ ok: true }),
    clearNotes: async () => ({ ok: true }),
    running: false,
    startRun: () => true,
    endRun: () => {},
    job: { active: null, outcome: null },
    beginJob: () => {},
    clearOutcome: () => {},
    ...extra,
  };
  return renderToStaticMarkup(
    <GenerationContext.Provider value={value}>
      <GenerateNotesBox {...props} />
    </GenerationContext.Provider>,
  );
}

const escaped = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Every attribute value in the markup. */
const attributeValues = (html: string) => [...html.matchAll(/\s[\w:-]+="([^"]*)"/g)].map((m) => m[1]);

afterEach(() => vi.unstubAllGlobals());

describe("the notes text in the markup", () => {
  it("appears once, as the textarea's content, and in no attribute", () => {
    const html = render(view());
    const body = escaped(SECRET);
    expect(html.split(body)).toHaveLength(2);
    expect(html).toMatch(new RegExp(`<textarea[^>]*>${body.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</textarea>`));
    for (const value of attributeValues(html)) {
      expect(value).not.toContain("SYNTHETIC-CLIENT-NOTE");
      expect(value).not.toContain("markup");
    }
  });

  it("is not in a form, has no field name, and asks the browser not to remember it", () => {
    const html = render(view());
    expect(html).not.toMatch(/<form|\sname="/);
    expect(html).toMatch(/<textarea[^>]*autoComplete="off"|<textarea[^>]*autocomplete="off"/i);
    expect(html).toMatch(/maxLength="20000"|maxlength="20000"/i);
  });

  it("a finalized report shows an empty read-only box with the sentence, and no Clear button", () => {
    const html = render(view({ text: "", status: "closed", hasStored: false }), {}, { finalized: true });
    expect(html).toMatch(/<textarea[^>]*readOnly=""|<textarea[^>]*readonly=""/i);
    expect(html).toContain("Notes are removed when a report is finalized.");
    expect(html).not.toContain("Clear notes");
    expect(html).not.toContain(escaped(SECRET));
  });

  it("even if a finalized report's provider still held text, the box does not show it", () => {
    expect(render(view(), {}, { finalized: true })).not.toContain("SYNTHETIC-CLIENT-NOTE");
  });
});

describe("the box's states", () => {
  it("is editable when loaded, read-only while loading, running, clearing, or closed", () => {
    expect(render(view())).not.toMatch(/readOnly=""|readonly=""/i);
    expect(render(view({ text: "", loaded: false, status: "loading" }))).toMatch(/readOnly=""|readonly=""/i);
    expect(render(view(), { running: true })).toMatch(/readOnly=""|readonly=""/i);
    expect(render(view({ clearing: true }))).toMatch(/readOnly=""|readonly=""/i);
    expect(render(view({ status: "closed" }))).toMatch(/readOnly=""|readonly=""/i);
  });

  it("the status is a polite live region tied to the box, and the box has a label", () => {
    const html = render(view({ status: "retrying" }));
    expect(html).toMatch(/id="generate-notes-box-status"[^>]*role="status"[^>]*aria-live="polite"|role="status"[^>]*aria-live="polite"[^>]*id="generate-notes-box-status"|id="generate-notes-box-status" role="status" aria-live="polite"/);
    expect(html).toMatch(/aria-describedby="generate-notes-box-help generate-notes-box-status"/);
    expect(html).toMatch(/<label for="generate-notes-box">Session notes<\/label>/);
    expect(html).toContain("Not saved, retrying");
  });

  it("says plainly that an emptied box keeps the saved notes, and keeps Clear notes available", () => {
    const html = render(view({ text: "", status: "empty_kept", hasStored: true }));
    expect(html).toContain("The box is empty. Your saved notes are kept until you press Clear notes.");
    expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Clear notes/);
  });

  it("Clear notes is off when there is nothing to clear", () => {
    expect(render(view({ text: "", status: "idle", hasStored: false }))).toMatch(/<button[^>]*disabled=""[^>]*>Clear notes/);
  });
});

describe("the notes never reach storage, an address or a log while the real autosave runs", () => {
  function trap(name: string) {
    return new Proxy({}, { get: () => { throw new Error(`${name} was touched`); }, set: () => { throw new Error(`${name} was touched`); } });
  }

  it("typing, saving, reloading and clearing touch no storage, and the text goes only in a PUT body", async () => {
    vi.useFakeTimers();
    try {
      for (const name of ["localStorage", "sessionStorage", "indexedDB", "document", "location", "history", "navigator"]) vi.stubGlobal(name, trap(name));
      const log = vi.spyOn(console, "log");
      const info = vi.spyOn(console, "info");
      const warn = vi.spyOn(console, "warn");
      const error = vi.spyOn(console, "error");
      const requests: { url: string; method: string; body: string | undefined }[] = [];
      let stored = "";
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          requests.push({ url, method: String(init.method), body: init.body as string | undefined });
          if (init.method === "PUT") stored = JSON.parse(String(init.body)).content;
          if (init.method === "DELETE") stored = "";
          return new Response(JSON.stringify({ data: init.method === "GET" ? { content: stored, hasExtraction: false, updatedAt: null } : { ok: true } }), { status: 200 });
        }),
      );
      const notes = new NotesAutosave(createNotesPorts(REPORT));
      notes.start();
      await vi.advanceTimersByTimeAsync(0);
      notes.setText(SECRET);
      await vi.advanceTimersByTimeAsync(2000);
      await notes.flush();
      notes.hide();
      notes.start();
      await vi.advanceTimersByTimeAsync(0);
      await notes.clear();

      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        `GET /api/reports/${REPORT}/notes`,
        `PUT /api/reports/${REPORT}/notes`,
        `GET /api/reports/${REPORT}/notes`,
        `DELETE /api/reports/${REPORT}/notes`,
      ]);
      for (const r of requests) {
        expect(r.url).not.toContain("SYNTHETIC");
        if (r.method !== "PUT") expect(r.body).toBeUndefined();
      }
      expect(JSON.parse(requests[1].body!)).toEqual({ content: SECRET });
      for (const spy of [log, info, warn, error]) expect(spy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

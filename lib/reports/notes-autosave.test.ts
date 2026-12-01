import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BACKOFF_MS, DEBOUNCE_MS, NotesAutosave, type LoadResult, type NotesPorts, type SaveResult } from "@/lib/reports/notes-autosave";

// A fake server: every call is recorded, and each answer can be held until the test releases it,
// so "one request at a time" and "latest text wins" are checked for real.
type Held<T> = { resolve: (v: T) => void };
function fake(initial: string | null = null) {
  const calls: string[] = [];
  const saves: string[] = [];
  let loadAnswers: LoadResult[] = [{ ok: true, content: initial ?? "" }];
  let saveAnswers: SaveResult[] = [];
  const saveHolds: Held<SaveResult>[] = [];
  let hold = false;
  let removeAnswer = { ok: true };
  let removeHold: Held<{ ok: boolean }> | null = null;
  let holdRemove = false;
  const ports: NotesPorts = {
    async load() {
      calls.push("load");
      return loadAnswers.length > 1 ? loadAnswers.shift()! : loadAnswers[0];
    },
    save(text) {
      calls.push("save");
      saves.push(text);
      if (hold) return new Promise<SaveResult>((resolve) => saveHolds.push({ resolve }));
      return Promise.resolve(saveAnswers.length > 0 ? saveAnswers.shift()! : { ok: true });
    },
    remove() {
      calls.push("remove");
      if (holdRemove) return new Promise((resolve) => (removeHold = { resolve }));
      return Promise.resolve(removeAnswer);
    },
  };
  return {
    ports,
    calls,
    saves,
    saveHolds,
    holdSaves: (v: boolean) => (hold = v),
    answerLoads: (...a: LoadResult[]) => (loadAnswers = a),
    answerSaves: (...a: SaveResult[]) => (saveAnswers = a),
    answerRemove: (r: { ok: boolean }) => (removeAnswer = r),
    holdRemoves: (v: boolean) => (holdRemove = v),
    releaseRemove: (r: { ok: boolean }) => removeHold?.resolve(r),
  };
}

async function started(initial: string | null = null) {
  const server = fake(initial);
  const notes = new NotesAutosave(server.ports);
  notes.start();
  await vi.advanceTimersByTimeAsync(0);
  return { server, notes };
}
const tick = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const retryable = (retryAfterSeconds: number | null = null): SaveResult => ({ ok: false, kind: "retry", retryAfterSeconds });

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("loading the stored notes", () => {
  it("fills the box from the server and says Saved", async () => {
    const { notes } = await started("Saw the child on Monday.");
    expect(notes.getView()).toMatchObject({ text: "Saw the child on Monday.", loaded: true, status: "saved" });
  });

  it("an empty answer is an empty, idle box", async () => {
    const { notes } = await started(null);
    expect(notes.getView()).toMatchObject({ text: "", loaded: true, status: "idle" });
  });

  it("the box ignores typing until the notes have been read", () => {
    const server = fake("stored");
    const notes = new NotesAutosave(server.ports);
    notes.setText("typed too early");
    expect(notes.getView().text).toBe("");
    expect(notes.getView().loaded).toBe(false);
  });

  it("a failed read retries with a growing wait and never saves over notes it has not read", async () => {
    const server = fake("stored");
    server.answerLoads({ ok: false, permanent: false }, { ok: false, permanent: false }, { ok: true, content: "stored" });
    const notes = new NotesAutosave(server.ports);
    notes.start();
    await tick(0);
    expect(notes.getView()).toMatchObject({ loaded: false, status: "load_retrying" });
    await tick(BACKOFF_MS[0]);
    expect(notes.getView().status).toBe("load_retrying");
    await tick(BACKOFF_MS[1]);
    expect(notes.getView()).toMatchObject({ loaded: true, text: "stored", status: "saved" });
    expect(server.saves).toEqual([]);
  });

  it("a read that cannot succeed (signed out, not found) stops retrying", async () => {
    const server = fake();
    server.answerLoads({ ok: false, permanent: true });
    const notes = new NotesAutosave(server.ports);
    notes.start();
    await tick(0);
    await tick(120_000);
    expect(notes.getView().status).toBe("load_failed");
    expect(server.calls.filter((c) => c === "load")).toHaveLength(1);
  });
});

describe("autosave", () => {
  it("saves once, 1.5 s after typing stops, however many keys were pressed", async () => {
    const { server, notes } = await started();
    notes.setText("a");
    await tick(DEBOUNCE_MS - 100);
    notes.setText("ab");
    await tick(DEBOUNCE_MS - 100);
    notes.setText("abc");
    expect(server.saves).toEqual([]);
    expect(notes.getView().status).toBe("saving");
    await tick(DEBOUNCE_MS);
    expect(server.saves).toEqual(["abc"]);
    expect(notes.getView()).toMatchObject({ text: "abc", status: "saved" });
  });

  it("sends nothing when the text is the same as what is stored", async () => {
    const { server, notes } = await started("same");
    notes.setText("same!");
    notes.setText("same");
    await tick(DEBOUNCE_MS * 2);
    expect(server.saves).toEqual([]);
    expect(notes.getView().status).toBe("saved");
  });

  it("never has two requests in flight, and the latest text wins", async () => {
    const { server, notes } = await started();
    server.holdSaves(true);
    notes.setText("first");
    await tick(DEBOUNCE_MS);
    expect(server.saves).toEqual(["first"]);
    notes.setText("second");
    notes.setText("third");
    await tick(DEBOUNCE_MS * 3); // the debounce fires while the first request is still out
    expect(server.saves).toEqual(["first"]);
    server.saveHolds[0].resolve({ ok: true });
    await tick(0);
    await tick(0);
    expect(server.saves).toEqual(["first", "third"]);
    expect(notes.getView().status).toBe("saving");
    server.saveHolds[1].resolve({ ok: true });
    await tick(0);
    expect(notes.getView()).toMatchObject({ text: "third", status: "saved" });
  });

  it("does not save blank text and does not delete the stored notes when the box is emptied by hand", async () => {
    const { server, notes } = await started("stored notes");
    notes.setText("");
    await tick(DEBOUNCE_MS * 2);
    expect(notes.getView()).toMatchObject({ text: "", status: "empty_kept" });
    notes.setText("   \n ");
    await tick(DEBOUNCE_MS * 2);
    expect(server.calls).toEqual(["load"]);
    expect(notes.hasUnsavedText()).toBe(false);
  });

  it("an empty box with nothing stored is simply idle", async () => {
    const { notes } = await started(null);
    notes.setText("x");
    notes.setText("");
    expect(notes.getView().status).toBe("idle");
  });
});

describe("a failed save", () => {
  it("keeps the typed text, says it is retrying, and keeps trying with a growing wait", async () => {
    const { server, notes } = await started();
    server.answerSaves(retryable(), retryable(), retryable(), retryable(), retryable(), retryable(), { ok: true });
    notes.setText("keep me");
    await tick(DEBOUNCE_MS);
    expect(notes.getView()).toMatchObject({ text: "keep me", status: "retrying" });
    let expected = 1;
    for (const wait of [...BACKOFF_MS, BACKOFF_MS[BACKOFF_MS.length - 1]]) {
      await tick(wait - 1);
      expect(server.saves).toHaveLength(expected);
      await tick(1);
      expected += 1;
      expect(server.saves).toHaveLength(expected);
      expect(notes.getView().text).toBe("keep me");
    }
    expect(notes.getView().status).toBe("saved");
    expect(new Set(server.saves)).toEqual(new Set(["keep me"]));
  });

  it("a 429 waits at least as long as Retry-After", async () => {
    const { server, notes } = await started();
    server.answerSaves(retryable(45), { ok: true });
    notes.setText("limited");
    await tick(DEBOUNCE_MS);
    expect(notes.getView().status).toBe("retrying");
    await tick(44_000);
    expect(server.saves).toHaveLength(1);
    await tick(1_000);
    expect(server.saves).toHaveLength(2);
    expect(notes.getView().status).toBe("saved");
  });

  it("typing again during the wait saves the newest text after the usual pause, not the old retry", async () => {
    const { server, notes } = await started();
    server.answerSaves(retryable());
    notes.setText("one");
    await tick(DEBOUNCE_MS);
    notes.setText("one two");
    await tick(DEBOUNCE_MS);
    expect(server.saves).toEqual(["one", "one two"]);
    expect(notes.getView()).toMatchObject({ text: "one two", status: "saved" });
  });

  it("a refusal that retrying cannot fix stops, keeps the text, and the next edit tries once more", async () => {
    const { server, notes } = await started();
    server.answerSaves({ ok: false, kind: "stop" }, { ok: true });
    notes.setText("refused");
    await tick(DEBOUNCE_MS);
    expect(notes.getView()).toMatchObject({ text: "refused", status: "not_saved" });
    await tick(120_000);
    expect(server.saves).toHaveLength(1);
    notes.setText("refused again");
    await tick(DEBOUNCE_MS);
    expect(server.saves).toEqual(["refused", "refused again"]);
    expect(notes.getView().status).toBe("saved");
  });

  it("a finalized report ends the box and nothing more is sent", async () => {
    const { server, notes } = await started();
    server.answerSaves({ ok: false, kind: "closed" });
    notes.setText("too late");
    await tick(DEBOUNCE_MS);
    expect(notes.getView().status).toBe("closed");
    notes.setText("more");
    await tick(DEBOUNCE_MS * 3);
    expect(server.saves).toEqual(["too late"]);
  });

  it("a call that throws is treated as a failed try, not a crash", async () => {
    const server = fake();
    const throwing: NotesPorts = { ...server.ports, save: () => Promise.reject(new Error("network")) };
    const notes = new NotesAutosave(throwing);
    notes.start();
    await tick(0);
    notes.setText("still here");
    await tick(DEBOUNCE_MS);
    expect(notes.getView()).toMatchObject({ text: "still here", status: "retrying" });
  });
});

describe("flush before Generate", () => {
  it("sends what is typed now without waiting for the pause, and reports success", async () => {
    const { server, notes } = await started();
    notes.setText("typed");
    const result = await notes.flush();
    expect(result).toEqual({ ok: true });
    expect(server.saves).toEqual(["typed"]);
    await tick(DEBOUNCE_MS * 2);
    expect(server.saves).toEqual(["typed"]);
  });

  it("waits for a save already in flight, then sends only if the text moved on", async () => {
    const { server, notes } = await started();
    server.holdSaves(true);
    notes.setText("early");
    await tick(DEBOUNCE_MS);
    const flushed = notes.flush();
    server.holdSaves(false);
    server.saveHolds[0].resolve({ ok: true });
    expect(await flushed).toEqual({ ok: true });
    expect(server.saves).toEqual(["early"]);
  });

  it("reports failure when the server does not take the text, so nothing is generated from older notes", async () => {
    const { server, notes } = await started("old notes");
    server.answerSaves(retryable(), retryable());
    notes.setText("new notes");
    const result = await notes.flush();
    expect(result).toEqual({ ok: false });
    expect(notes.getView()).toMatchObject({ text: "new notes", status: "retrying" });
  });

  it("cuts a retry wait short for one immediate try", async () => {
    const { server, notes } = await started();
    server.answerSaves(retryable(), { ok: true });
    notes.setText("hello");
    await tick(DEBOUNCE_MS);
    expect(notes.getView().status).toBe("retrying");
    const result = await notes.flush();
    expect(result).toEqual({ ok: true });
    expect(server.saves).toEqual(["hello", "hello"]);
  });

  it("is a success when there is nothing new to save", async () => {
    const { server, notes } = await started("stored");
    expect(await notes.flush()).toEqual({ ok: true });
    expect(server.saves).toEqual([]);
  });

  it("is a failure before the notes were read or after the report was finalized", async () => {
    const server = fake();
    const early = new NotesAutosave(server.ports);
    expect(await early.flush()).toEqual({ ok: false });
    const { notes } = await started();
    notes.discard();
    expect(await notes.flush()).toEqual({ ok: false });
  });
});

describe("Clear notes", () => {
  it("deletes, empties the box and says nothing is saved", async () => {
    const { server, notes } = await started("to be cleared");
    const result = await notes.clear();
    expect(result).toEqual({ ok: true });
    expect(server.calls).toEqual(["load", "remove"]);
    expect(notes.getView()).toMatchObject({ text: "", status: "idle", clearing: false, clearFailed: false });
    expect(notes.hasUnsavedText()).toBe(false);
  });

  it("waits for a save in flight first, so a late save cannot bring the notes back", async () => {
    const { server, notes } = await started();
    server.holdSaves(true);
    notes.setText("racing");
    await tick(DEBOUNCE_MS);
    const cleared = notes.clear();
    await tick(0);
    expect(server.calls).toEqual(["load", "save"]);
    server.saveHolds[0].resolve({ ok: true });
    await cleared;
    expect(server.calls).toEqual(["load", "save", "remove"]);
    expect(notes.getView().text).toBe("");
  });

  it("a failed delete keeps the text and says so; the text is still what the server holds", async () => {
    const { server, notes } = await started("keep");
    server.answerRemove({ ok: false });
    const result = await notes.clear();
    expect(result).toEqual({ ok: false });
    expect(notes.getView()).toMatchObject({ text: "keep", clearFailed: true, status: "saved" });
  });

  it("typing and saving are paused while it runs", async () => {
    const { server, notes } = await started("stored");
    server.holdRemoves(true);
    const cleared = notes.clear();
    notes.setText("ignored");
    await tick(DEBOUNCE_MS * 2);
    expect(notes.getView()).toMatchObject({ text: "stored", clearing: true });
    expect(server.saves).toEqual([]);
    server.releaseRemove({ ok: true });
    await cleared;
    expect(notes.getView().text).toBe("");
  });

  it("emptying the box by hand and reloading brings the stored notes back (the stored copy was never deleted)", async () => {
    const server = fake("stored for good");
    const first = new NotesAutosave(server.ports);
    first.start();
    await tick(0);
    first.setText("");
    await tick(DEBOUNCE_MS * 2);
    expect(server.calls).not.toContain("remove");
    const afterReload = new NotesAutosave(server.ports);
    afterReload.start();
    await tick(0);
    expect(afterReload.getView().text).toBe("stored for good");
  });
});

describe("a page that is hidden and shown again (Next keeps it alive)", () => {
  it("hiding sends what is typed at once and stops the timers", async () => {
    const { server, notes } = await started();
    notes.setText("last words");
    notes.hide();
    await tick(0);
    expect(server.saves).toEqual(["last words"]);
    await tick(DEBOUNCE_MS * 3);
    expect(server.saves).toEqual(["last words"]);
  });

  it("hiding with nothing new sends nothing", async () => {
    const { server, notes } = await started("stored");
    notes.hide();
    await tick(DEBOUNCE_MS);
    expect(server.saves).toEqual([]);
  });

  it("a hidden page does not keep retrying; showing it resumes and saves the typed text", async () => {
    const { server, notes } = await started();
    server.answerSaves(retryable(), { ok: true });
    notes.setText("offline words");
    notes.hide();
    await tick(0);
    expect(notes.getView().status).toBe("retrying");
    await tick(BACKOFF_MS[BACKOFF_MS.length - 1] * 3);
    expect(server.saves).toHaveLength(1);
    notes.start();
    await tick(0);
    expect(server.saves).toEqual(["offline words", "offline words"]);
    expect(notes.getView()).toMatchObject({ text: "offline words", status: "saved" });
  });

  it("showing a clean box again reads the stored notes, so another browser's newer text is not overwritten later", async () => {
    const { server, notes } = await started("version one");
    server.answerLoads({ ok: true, content: "version two, from another browser" });
    notes.hide();
    notes.start();
    await tick(0);
    expect(notes.getView().text).toBe("version two, from another browser");
    expect(server.saves).toEqual([]);
  });

  it("showing a box with unsaved text keeps the typed text and never replaces it with the stored copy", async () => {
    const { server, notes } = await started("version one");
    server.holdSaves(true);
    notes.setText("version one plus typing");
    notes.hide();
    server.holdSaves(false);
    server.answerLoads({ ok: true, content: "someone else" });
    notes.start();
    await tick(0);
    expect(notes.getView().text).toBe("version one plus typing");
  });

  it("a failed refresh keeps what is on screen", async () => {
    const { server, notes } = await started("on screen");
    server.answerLoads({ ok: false, permanent: false });
    notes.hide();
    notes.start();
    await tick(0);
    expect(notes.getView()).toMatchObject({ text: "on screen", status: "saved", loaded: true });
  });
});

describe("a finalized report", () => {
  it("drops the local text and stops everything", async () => {
    const { server, notes } = await started();
    notes.setText("about to vanish");
    notes.discard();
    await tick(DEBOUNCE_MS * 3);
    expect(notes.getView()).toMatchObject({ text: "", status: "closed" });
    expect(server.saves).toEqual([]);
    notes.setText("ignored");
    expect(notes.getView().text).toBe("");
  });
});

describe("what a leave warning is for", () => {
  it("is true only for typed text the server does not hold yet", async () => {
    const { notes } = await started("stored");
    expect(notes.hasUnsavedText()).toBe(false);
    notes.setText("stored plus");
    expect(notes.hasUnsavedText()).toBe(true);
    await notes.flush();
    expect(notes.hasUnsavedText()).toBe(false);
  });

  it("stays true while saves are failing", async () => {
    const { server, notes } = await started();
    server.answerSaves(retryable(), retryable());
    notes.setText("not stored");
    await tick(DEBOUNCE_MS);
    expect(notes.hasUnsavedText()).toBe(true);
  });
});

describe("the view", () => {
  it("notifies listeners on every change and hands out a new object each time", async () => {
    const { notes } = await started();
    const seen: unknown[] = [];
    const off = notes.subscribe(() => seen.push(notes.getView()));
    notes.setText("a");
    notes.setText("ab");
    expect(seen.length).toBe(2);
    expect(seen[0]).not.toBe(seen[1]);
    off();
    notes.setText("abc");
    expect(seen.length).toBe(2);
  });
});

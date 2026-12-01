/**
 * The session-notes box's save logic, kept out of the components so it is tested with fake timers
 * and no browser. The server is the only store (GET, PUT and DELETE /api/reports/{id}/notes); this
 * holds the text the person is typing in memory, decides WHEN to save it, and says what is going on.
 * It never writes the text anywhere else: no storage, no address, no cookie, no log.
 *
 * Rules (Sam, 2026-11-25 and the plan of 2026-12-02):
 *  - Autosave 1.5 s after typing stops. One request at a time. The latest text wins: the text is
 *    read when a request is SENT, never when it was scheduled. No request when nothing changed.
 *  - A failed save never touches the typed text. A network failure, a 5xx or a 429 keeps retrying
 *    with a growing wait (a 429 waits at least its Retry-After) for as long as the page is open.
 *    A refusal that retrying cannot fix (400, 401, 403, 404) stops and waits for the next edit;
 *    409 means the report was finalized (it keeps no notes) and ends the box.
 *  - The box is read-only until the stored notes have been read, and a failed read never lets a
 *    save overwrite notes that were not read.
 *  - Text the person empties by hand is NOT saved (the server refuses blank text) and does NOT
 *    delete the stored notes: only Clear notes does that. Reloading brings the stored notes back.
 *  - `flush()` is awaited before Generate so the server reads exactly what is in the box.
 */

export type NotesStatus =
  /** Reading the stored notes. */
  | "loading"
  /** The read failed and is being retried. */
  | "load_retrying"
  /** The read failed and will not be retried by itself. */
  | "load_failed"
  /** Nothing typed, nothing stored. */
  | "idle"
  /** A save is waiting for the typing to stop, or is in flight. */
  | "saving"
  | "saved"
  /** A save failed in a way that may pass; it is being retried. */
  | "retrying"
  /** A save was refused and will not be retried by itself; the next edit tries once more. */
  | "not_saved"
  /** The box was emptied by hand; the stored notes are kept until Clear notes. */
  | "empty_kept"
  /** The report was finalized: no notes are kept. */
  | "closed";

export type NotesView = {
  text: string;
  /** The stored notes have been read: the box may be edited. */
  loaded: boolean;
  status: NotesStatus;
  /** Clear notes is running. */
  clearing: boolean;
  /** The last Clear notes failed (the text is still saved). */
  clearFailed: boolean;
  /** The server holds notes for this report (so Clear notes has something to remove). */
  hasStored: boolean;
};

export type LoadResult = { ok: true; content: string } | { ok: false; permanent: boolean };
export type SaveResult = { ok: true } | { ok: false; kind: "retry"; retryAfterSeconds: number | null } | { ok: false; kind: "stop" } | { ok: false; kind: "closed" };

export type NotesPorts = {
  load(): Promise<LoadResult>;
  save(text: string): Promise<SaveResult>;
  remove(): Promise<{ ok: boolean }>;
};

export const DEBOUNCE_MS = 1500;
/** Waits between retries of a failed save or read; the last one repeats. */
export const BACKOFF_MS = [2000, 4000, 8000, 16000, 30000] as const;

const blank = (text: string) => text.trim().length === 0;

export class NotesAutosave {
  private text = "";
  /** What the server holds (null: nothing stored). */
  private stored: string | null = null;
  private loaded = false;
  private hidden = false;
  private status: NotesStatus = "loading";
  private clearing = false;
  private clearFailed = false;
  private closed = false;
  private attempt = 0;
  private inFlight: Promise<void> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private loading = false;
  private view: NotesView;
  private listeners = new Set<() => void>();

  constructor(
    private readonly ports: NotesPorts,
    private readonly timing: { debounceMs: number; backoffMs: readonly number[] } = { debounceMs: DEBOUNCE_MS, backoffMs: BACKOFF_MS },
  ) {
    this.view = this.makeView();
  }

  // ---- what the components read ----

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  getView = (): NotesView => this.view;

  /** Text that is typed but not stored yet (what a leave warning is for). */
  hasUnsavedText(): boolean {
    return this.loaded && !this.closed && !blank(this.text) && this.text !== this.stored;
  }

  // ---- what the components do ----

  /** Read the stored notes (first load, or again when the page is shown). Safe to call at any time. */
  start(): void {
    this.hidden = false;
    if (this.closed || this.loading) return;
    if (this.loaded) {
      // Shown again: keep what is typed, otherwise take whatever another browser saved since.
      if (this.hasUnsavedText()) this.sendSoon(0);
      else void this.load();
      return;
    }
    this.cancelTimers();
    void this.load();
  }

  setText(text: string): void {
    if (!this.loaded || this.closed || this.clearing) return;
    this.text = text;
    this.clearFailed = false;
    this.cancelTimers();
    if (blank(text)) {
      this.status = this.stored !== null && !blank(this.stored) ? "empty_kept" : "idle";
    } else if (text === this.stored) {
      this.status = "saved";
    } else {
      this.status = "saving";
      this.sendSoon(this.timing.debounceMs);
    }
    this.emit();
  }

  /**
   * Save what is typed now and say whether the server holds it. Cuts any wait short for one
   * immediate try. Nothing to save (blank, or already stored) is a success: the caller decides
   * whether blank notes may be used.
   */
  async flush(): Promise<{ ok: boolean }> {
    this.cancelTimers();
    if (this.closed || !this.loaded) return { ok: false };
    if (this.inFlight) await this.inFlight;
    if (this.closed) return { ok: false };
    if (blank(this.text) || this.text === this.stored) return { ok: true };
    await this.send();
    return { ok: this.text === this.stored || blank(this.text) };
  }

  /** Clear notes: waits for a save in flight (so it cannot bring the row back), then deletes. */
  async clear(): Promise<{ ok: boolean }> {
    if (this.closed || !this.loaded || this.clearing) return { ok: false };
    this.clearing = true;
    this.clearFailed = false;
    this.cancelTimers();
    this.emit();
    if (this.inFlight) await this.inFlight;
    this.cancelTimers();
    const result = await this.ports.remove().catch(() => ({ ok: false }));
    this.clearing = false;
    if (result.ok) {
      this.text = "";
      this.stored = null;
      this.attempt = 0;
      this.status = "idle";
    } else {
      this.clearFailed = true;
      if (this.hasUnsavedText()) {
        this.status = "saving";
        this.sendSoon(this.timing.debounceMs);
      }
    }
    this.emit();
    return { ok: result.ok };
  }

  /** The page is hidden or leaving: send what is typed now (not awaited) and stop the timers. */
  hide(): void {
    this.hidden = true;
    this.cancelTimers();
    if (this.hasUnsavedText() && !this.inFlight) void this.send();
  }

  /** The report was finalized: the server deleted the notes. Drop the local copy and stop. */
  discard(): void {
    this.cancelTimers();
    this.text = "";
    this.stored = null;
    this.closed = true;
    this.loaded = true;
    this.status = "closed";
    this.emit();
  }

  // ---- inside ----

  private makeView(): NotesView {
    return { text: this.text, loaded: this.loaded, status: this.status, clearing: this.clearing, clearFailed: this.clearFailed, hasStored: this.stored !== null };
  }

  private emit(): void {
    this.view = this.makeView();
    for (const listener of this.listeners) listener();
  }

  private cancelTimers(): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.debounceTimer = null;
    this.retryTimer = null;
  }

  private backoff(): number {
    const steps = this.timing.backoffMs;
    return steps[Math.min(Math.max(this.attempt - 1, 0), steps.length - 1)];
  }

  private sendSoon(ms: number): void {
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.send();
    }, ms);
  }

  private async load(): Promise<void> {
    this.loading = true;
    if (!this.loaded) {
      this.status = this.attempt > 0 ? "load_retrying" : "loading";
      this.emit();
    }
    const result = await this.ports.load().catch((): LoadResult => ({ ok: false, permanent: false }));
    this.loading = false;
    if (this.closed) return;
    if (!result.ok) {
      if (this.loaded) return; // a failed refresh keeps what is there
      if (result.permanent) {
        this.status = "load_failed";
      } else {
        this.attempt += 1;
        this.status = "load_retrying";
        if (!this.hidden) {
          this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            void this.load();
          }, this.backoff());
        }
      }
      this.emit();
      return;
    }
    // The answer is applied only if nothing was typed meanwhile (a refresh of a clean box).
    if (this.loaded && this.hasUnsavedText()) return;
    this.attempt = 0;
    this.loaded = true;
    this.stored = blank(result.content) ? null : result.content;
    this.text = this.stored ?? "";
    this.status = this.stored === null ? "idle" : "saved";
    this.emit();
  }

  /** One request at a time; the text is read now, so the latest text wins. */
  private send(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (this.closed || !this.loaded || this.clearing) return Promise.resolve();
    this.cancelTimers();
    const text = this.text;
    if (blank(text) || text === this.stored) return Promise.resolve();
    this.status = "saving";
    this.emit();
    const run = this.ports
      .save(text)
      .catch((): SaveResult => ({ ok: false, kind: "retry", retryAfterSeconds: null }))
      .then((result) => this.saved(text, result));
    this.inFlight = run.finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private saved(sent: string, result: SaveResult): void {
    if (result.ok) {
      this.stored = sent;
      this.attempt = 0;
      if (this.text === sent) this.status = "saved";
      else if (blank(this.text)) this.status = "empty_kept";
      else if (this.debounceTimer === null) {
        // Typed more while this was in flight and nothing is waiting: send the newest text next.
        this.status = "saving";
        this.sendSoon(0);
      }
    } else if (result.kind === "closed") {
      this.closed = true;
      this.status = "closed";
    } else if (result.kind === "stop") {
      this.status = "not_saved";
    } else {
      this.attempt += 1;
      this.status = "retrying";
      // A hidden page does not keep retrying; showing it again resumes (start()).
      if (this.debounceTimer === null && !this.hidden) {
        const wait = Math.max(this.backoff(), (result.retryAfterSeconds ?? 0) * 1000);
        this.retryTimer = setTimeout(() => {
          this.retryTimer = null;
          void this.send();
        }, wait);
      }
    }
    this.emit();
  }
}

"use client";

import { useRouter } from "next/navigation";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, useTransition, type ReactNode } from "react";
import { nextStep, type Run } from "@/lib/reports/generate-flow";
import { GenerationJobWatcher, type JobState } from "@/lib/reports/generation-job";
import { POLL_GIVE_UP_MS } from "@/lib/reports/generation-poll";
import { createNotesPorts } from "@/lib/reports/notes-call";
import { NotesAutosave, type NotesView } from "@/lib/reports/notes-autosave";

// Report-level state for Generate and Regenerate, shared by every section on the page: the session
// notes (real mode) and "a run is in flight" (which pauses saving and finalizing). Only the page
// mounts it, and only for a person who can write; everywhere else the defaults below apply
// (no run, no notes), so an admin's page holds none of this.
//
// THE SERVER IS THE STORE for the notes (Sam, 2026-11-25: they are kept so they are never
// retyped; GET, PUT and DELETE /api/reports/{id}/notes). This component only holds the text the
// person is typing, in memory, and saves it by itself (lib/reports/notes-autosave.ts decides when).
// Nothing is written anywhere else: no storage, no address, no cookie, no log
// (components/reports/generate-ui.test.ts scans for that).
//
// Leaving the page does not lose anything. Next keeps a page you leave alive and hidden (React
// <Activity>) and runs this effect's cleanup when it hides it or unmounts it: whatever is typed is
// sent at once, and the timers stop. When the page is shown again the box is read from the server
// again if nothing is typed, so another browser's newer notes are not overwritten later. Switching
// to another browser tab or window changes nothing (no visibility, blur or focus listener here):
// a psychologist copies notes in from another tab. A reload reads the stored notes back.
//
// ASYNC GENERATION (the server runs with GENERATION_ASYNC=on; the page cannot know, so it handles
// both answers). A 202 hands the queued job to `beginJob`; the watcher (lib/reports/generation-job.ts)
// polls GET /api/reports/{id}/generation until it ends. While a job is queued or running `running`
// is true, so every Generate and Regenerate button on the page is disabled, saving and finalizing are
// paused (as for a synchronous run), and the status line (generation-job-status.tsx, placed by the page inside the provider) says so. Opening
// the page reads that poll once, so a reload or a second tab mid-run resumes the watch. Leaving the
// page (unmount, or Next hiding it) stops the poll and every timer; the run goes on in the server.
// With the flag off nothing here ever starts a poll beyond that one read, which finds no job.
//
// A leave warning exists only while something typed is not stored yet (a save is waiting or
// failing), so a closed tab cannot silently lose it. It does not use the unsaved-changes store
// (that one is for section text and would make Finalize and Download say "unsaved").

export type Generation = {
  realMode: boolean;
  /** The text in the box (read from the server first, then typed). */
  notes: string;
  /** The box has been filled from the server and may be edited. */
  notesLoaded: boolean;
  notesView: NotesView;
  /** Real mode needs notes in the box; stub needs none. */
  notesReady: boolean;
  setNotes: (notes: string) => void;
  /** Save what is typed now; `ok: false` means the server does not hold it. */
  flushNotes: () => Promise<{ ok: boolean }>;
  /** Delete the stored notes and empty the box. */
  clearNotes: () => Promise<{ ok: boolean }>;
  running: boolean;
  /** False when a run is already in flight (one at a time per page). */
  startRun: () => boolean;
  endRun: () => void;
  /** The async job (GENERATION_ASYNC=on): queued or running, and how the last one ended. */
  job: JobState;
  /** A 202 came back: watch the job. Also ends the request's own run, so `running` carries straight over. */
  beginJob: (sectionId: string, run: Run, pollAfterSeconds: number) => void;
  /** The person (or a dialog) is done with how the last job ended. */
  clearOutcome: () => void;
};

const EMPTY_VIEW: NotesView = { text: "", loaded: false, status: "loading", clearing: false, clearFailed: false, hasStored: false };

const NO_JOB: JobState = { active: null, outcome: null };

const NONE: Generation = {
  realMode: false,
  notes: "",
  notesLoaded: false,
  notesView: EMPTY_VIEW,
  notesReady: false,
  setNotes: () => {},
  flushNotes: async () => ({ ok: true }),
  clearNotes: async () => ({ ok: false }),
  running: false,
  startRun: () => false,
  endRun: () => {},
  job: NO_JOB,
  beginJob: () => {},
  clearOutcome: () => {},
};

// Exported so a test can render the box with a value of its own (there is no browser to type in).
export const GenerationContext = createContext<Generation>(NONE);

/** True while a generation is running on this page; always false outside the provider. */
export function useGenerationRunning(): boolean {
  return useContext(GenerationContext).running;
}

export function useGeneration(): Generation {
  return useContext(GenerationContext);
}

/** Whether the page reads itself again after a job ended this way (text was stored, or a failure that may have moved the report). */
function outcomeNeedsRefresh(answer: Parameters<typeof nextStep>[0], realMode: boolean): boolean {
  const step = nextStep(answer, realMode);
  return step.step === "done" || (step.step === "error" && step.refresh);
}

export function GenerationProvider({
  reportId,
  realMode,
  finalized,
  children,
}: {
  reportId: string;
  realMode: boolean;
  /** The report is finalized: the server deleted its notes and keeps none. */
  finalized: boolean;
  children: ReactNode;
}) {
  const [notes] = useState(() => new NotesAutosave(createNotesPorts(reportId)));
  const notesView = useSyncExternalStore(notes.subscribe, notes.getView, notes.getView);
  const notesActive = realMode && !finalized;
  const [requestRunning, setRequestRunning] = useState(false);
  const runningRef = useRef(false);
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [watcher] = useState(() => new GenerationJobWatcher(reportId));
  const job = useSyncExternalStore(watcher.subscribe, watcher.getState, watcher.getState);
  // One run at a time: the request itself, then (async) the job it queued, then the page re-reading itself.
  const running = requestRunning || job.active !== null || refreshing;

  // Open (or shown again): see whether a run is already going on. Leaving or being hidden stops the poll.
  // A page shown again after being hidden also reads itself again if a run ended while it was away (its
  // data is the old copy: stored text and an enabled button would disagree).
  const hiddenAtRef = useRef<number | null>(null);
  useEffect(() => {
    if (finalized) return;
    const since = hiddenAtRef.current === null ? null : hiddenAtRef.current - POLL_GIVE_UP_MS;
    void watcher.resume(() => !runningRef.current, since).then((seen) => {
      if (seen === "ended_recently") startRefresh(() => router.refresh());
    });
    return () => {
      hiddenAtRef.current = Date.now();
      watcher.stop();
    };
  }, [watcher, finalized, router]);

  // A job ended with text stored (or a failure that may have moved the report): read the page again.
  const outcomeId = job.outcome?.id ?? null;
  const outcomeRefresh = job.outcome ? outcomeNeedsRefresh(job.outcome.answer, realMode) : false;
  useEffect(() => {
    if (outcomeId !== null && outcomeRefresh) startRefresh(() => router.refresh());
  }, [outcomeId, outcomeRefresh, router]);

  // Read the stored notes, and send whatever is typed when the page is hidden or leaves.
  useEffect(() => {
    if (!notesActive) return;
    notes.start();
    return () => notes.hide();
  }, [notes, notesActive]);

  // Finalized: the database already deleted the notes; drop the local copy too.
  useEffect(() => {
    if (realMode && finalized) notes.discard();
  }, [notes, realMode, finalized]);

  // The one leave warning: only while typed text is not stored yet.
  const unsaved = notesActive && notes.hasUnsavedText();
  useEffect(() => {
    if (!unsaved) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);

  const startRun = useCallback(() => {
    if (runningRef.current) return false;
    runningRef.current = true;
    setRequestRunning(true);
    watcher.clearOutcome();
    return true;
  }, [watcher]);
  const endRun = useCallback(() => {
    runningRef.current = false;
    setRequestRunning(false);
  }, []);
  const beginJob = useCallback(
    (sectionId: string, run: Run, pollAfterSeconds: number) => {
      watcher.begin(sectionId, run, pollAfterSeconds);
      runningRef.current = false;
      setRequestRunning(false);
    },
    [watcher],
  );
  const clearOutcome = useCallback(() => watcher.clearOutcome(), [watcher]);
  const setNotes = useCallback((text: string) => notes.setText(text), [notes]);
  const flushNotes = useCallback(() => notes.flush(), [notes]);
  const clearNotes = useCallback(() => notes.clear(), [notes]);

  const notesReady = !realMode || (notesView.loaded && notesView.text.trim().length > 0);
  const value = useMemo<Generation>(
    () => ({ realMode, notes: notesView.text, notesLoaded: notesView.loaded, notesView, notesReady, setNotes, flushNotes, clearNotes, running, startRun, endRun, job, beginJob, clearOutcome }),
    [realMode, notesView, notesReady, setNotes, flushNotes, clearNotes, running, startRun, endRun, job, beginJob, clearOutcome],
  );
  return <GenerationContext.Provider value={value}>{children}</GenerationContext.Provider>;
}

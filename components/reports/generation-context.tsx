"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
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
};

const EMPTY_VIEW: NotesView = { text: "", loaded: false, status: "loading", clearing: false, clearFailed: false, hasStored: false };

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
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);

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
    setRunning(true);
    return true;
  }, []);
  const endRun = useCallback(() => {
    runningRef.current = false;
    setRunning(false);
  }, []);
  const setNotes = useCallback((text: string) => notes.setText(text), [notes]);
  const flushNotes = useCallback(() => notes.flush(), [notes]);
  const clearNotes = useCallback(() => notes.clear(), [notes]);

  const notesReady = !realMode || (notesView.loaded && notesView.text.trim().length > 0);
  const value = useMemo<Generation>(
    () => ({ realMode, notes: notesView.text, notesLoaded: notesView.loaded, notesView, notesReady, setNotes, flushNotes, clearNotes, running, startRun, endRun }),
    [realMode, notesView, notesReady, setNotes, flushNotes, clearNotes, running, startRun, endRun],
  );
  return <GenerationContext.Provider value={value}>{children}</GenerationContext.Provider>;
}

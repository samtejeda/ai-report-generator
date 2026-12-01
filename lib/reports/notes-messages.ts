import type { NotesStatus, NotesView } from "@/lib/reports/notes-autosave";

/**
 * Every sentence the session-notes box adds for stored notes (Sam, 2026-11-25 and 2026-12-02). All
 * PLACEHOLDER wording until the practice owner rewords it, except the three save states, which Sam
 * wrote: "Saving…", "Saved" and "Not saved, retrying". The box heading, help, Clear button and the
 * "removed when a report is finalized" sentence live in generate-messages.ts with the rest.
 */

export const NOTES_STATUS_LOADING = "Loading your notes…";
export const NOTES_STATUS_LOAD_RETRYING = "Your notes could not be loaded. Trying again.";
export const NOTES_STATUS_LOAD_FAILED = "Your notes could not be loaded. Reload the page.";
export const NOTES_STATUS_NOTHING_SAVED = "Nothing saved.";
export const NOTES_STATUS_SAVING = "Saving…";
export const NOTES_STATUS_SAVED = "Saved";
export const NOTES_STATUS_RETRYING = "Not saved, retrying";
export const NOTES_STATUS_NOT_SAVED = "Not saved. Your text is still here. Change it to try again.";
// Said plainly because an emptied box looks like deleted notes: it is not (reloading brings them back).
export const NOTES_STATUS_EMPTY_KEPT = "The box is empty. Your saved notes are kept until you press Clear notes.";
export const NOTES_STATUS_CLEARING = "Clearing…";

export const NOTES_CLEAR_HEADING = "Clear these notes?";
export const NOTES_CLEAR_BODY = "The saved notes for this report are deleted. This cannot be undone.";
export const NOTES_CLEAR_KEEP_BUTTON = "Keep my notes";
export const NOTES_CLEAR_FAILED = "The notes could not be cleared. They are still saved.";

/** Generate needs the server to hold exactly what is in the box; when it could not be saved, nothing is generated. */
export const NOTES_FLUSH_FAILED = "Your notes could not be saved yet, so nothing was generated. Wait until the box says Saved, then try again.";

const STATUS_TEXT: Record<Exclude<NotesStatus, "closed">, string> = {
  loading: NOTES_STATUS_LOADING,
  load_retrying: NOTES_STATUS_LOAD_RETRYING,
  load_failed: NOTES_STATUS_LOAD_FAILED,
  idle: NOTES_STATUS_NOTHING_SAVED,
  saving: NOTES_STATUS_SAVING,
  saved: NOTES_STATUS_SAVED,
  retrying: NOTES_STATUS_RETRYING,
  not_saved: NOTES_STATUS_NOT_SAVED,
  empty_kept: NOTES_STATUS_EMPTY_KEPT,
};

/** The quiet line next to the box. A finalized report's sentence is shown by the box itself. */
export function notesStatusText(view: Pick<NotesView, "status" | "clearing">): string {
  if (view.clearing) return NOTES_STATUS_CLEARING;
  return view.status === "closed" ? "" : STATUS_TEXT[view.status];
}

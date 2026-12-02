"use client";

import { useId, useRef } from "react";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Note } from "@/components/ui/note";
import { useConfirm } from "@/components/ui/use-confirm";
import { fieldDescribedBy, textareaClass } from "@/components/ui/field";
import { useGeneration } from "@/components/reports/generation-context";
import { NOTES_BOX_ID } from "@/lib/reports/generate-flow";
import { MAX_NOTES_CHARS } from "@/lib/reports/generation-limits";
import { NOTES_CLEAR_BUTTON, NOTES_FINALIZED_NOTE, NOTES_HEADING, NOTES_HELP } from "@/lib/reports/generate-messages";
import { NOTES_CLEAR_BODY, NOTES_CLEAR_FAILED, NOTES_CLEAR_HEADING, NOTES_CLEAR_KEEP_BUTTON, notesStatusText } from "@/lib/reports/notes-messages";
import type { ConfirmText } from "@/lib/ui/confirm-messages";
import { useResetWhenHidden } from "@/lib/ui/reset-when-hidden";

// The question before Clear notes: the same words as before, now in the shared dialog.
const CLEAR_NOTES_CONFIRM: ConfirmText = { heading: NOTES_CLEAR_HEADING, body: NOTES_CLEAR_BODY, confirm: NOTES_CLEAR_BUTTON, cancel: NOTES_CLEAR_KEEP_BUTTON };

// The one session-notes box for the whole report (real mode). The notes are stored on the server
// and saved by themselves while the person types (components/reports/generation-context.tsx and
// lib/reports/notes-autosave.ts); this only shows the text and a quiet status. It is deliberately
// outside any form element, has no field name (nothing can submit it) and no autofill, and the
// text is never an attribute value. It is read-only, not disabled, while the notes are being read,
// while a run is in flight and while they are being cleared, so the cursor and the text stay put.
// On a finalized report it is read-only and empty: the server keeps no notes for it.
export function GenerateNotesBox({ finalized = false }: { finalized?: boolean }) {
  const { notes, notesView, setNotes, clearNotes, running } = useGeneration();
  const headingId = useId();
  const clearRef = useRef<HTMLButtonElement>(null);
  // Cancel and Esc put the cursor back on the Clear notes button, as before.
  const confirm = useConfirm(CLEAR_NOTES_CONFIRM, { destructive: true, afterCancelClose: () => clearRef.current?.focus() });
  const statusId = `${NOTES_BOX_ID}-status`;
  // The question is a message, not a draft: let go of it when Next hides the page.
  useResetWhenHidden(confirm.close);

  const closed = finalized || notesView.status === "closed";
  const readOnly = closed || running || !notesView.loaded || notesView.clearing;
  const status = closed ? NOTES_FINALIZED_NOTE : notesStatusText(notesView);

  async function clear() {
    const result = await clearNotes();
    if (result.ok) document.getElementById(NOTES_BOX_ID)?.focus();
  }

  return (
    <Card as="section" aria-labelledby={headingId} className="flex flex-col gap-3">
      <h2 id={headingId} className="text-xl">
        <label htmlFor={NOTES_BOX_ID}>{NOTES_HEADING}</label>
      </h2>
      <p id={`${NOTES_BOX_ID}-help`} className="text-sm text-muted-foreground">
        {NOTES_HELP}
      </p>
      <textarea
        id={NOTES_BOX_ID}
        aria-describedby={`${fieldDescribedBy(NOTES_BOX_ID, { help: true })} ${statusId}`}
        value={finalized ? "" : notes}
        onChange={(e) => setNotes(e.target.value)}
        readOnly={readOnly}
        rows={8}
        maxLength={MAX_NOTES_CHARS}
        autoComplete="off"
        className={textareaClass}
      />
      <p id={statusId} role="status" aria-live="polite" className="min-h-6 text-sm text-muted-foreground">
        {status}
      </p>
      {notesView.clearFailed ? (
        <Note tone="danger" role="alert">
          {NOTES_CLEAR_FAILED}
        </Note>
      ) : null}
      {finalized ? null : (
        <div>
          <Button ref={clearRef} type="button" variant="secondary" onClick={() => confirm.ask(() => void clear())} disabled={readOnly || (!notesView.hasStored && notes.length === 0)}>
            {NOTES_CLEAR_BUTTON}
          </Button>
        </div>
      )}
      {confirm.dialog}
    </Card>
  );
}

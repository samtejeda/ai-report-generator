"use client";

import { useEffect, useRef, useState } from "react";
import { Note } from "@/components/ui/note";
import { WorkingState } from "@/components/ui/working-state";
import { useGeneration } from "@/components/reports/generation-context";
import { nextStep } from "@/lib/reports/generate-flow";
import { elapsedText, generatedResult, JOB_LEAVE_NOTE, JOB_STATUS } from "@/lib/reports/generate-messages";

// The report-level line for an async generation (the server runs with GENERATION_ASYNC=on; see the
// note in generation-context.tsx). It says "Generating…" with the time so far while a job is queued
// or running (also when the page was reopened mid-run), then how it ended: the same result line and
// the same sentences for a failure as the synchronous run shows. The two questions a run can end
// with (thin notes, a person's own text about to be replaced) are NOT shown here; the Generate
// button of that section asks them, in the same dialog as for a synchronous run.
// Words and codes only: no notes, no section text, no ids. Status text is in a polite live region.
export function GenerationJobStatus() {
  const { job, realMode } = useGeneration();
  const originMs = job.active?.originMs ?? null;
  const [now, setNow] = useState(0);
  const resultRef = useRef<HTMLDivElement>(null);

  // The elapsed time ticks once a second, only while a job is active; the interval ends with it.
  useEffect(() => {
    if (originMs === null) return;
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0); // the time so far at once (a page reopened mid-run starts well past zero)
    const id = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(id);
    };
  }, [originMs]);

  const step = job.outcome ? nextStep(job.outcome.answer, realMode) : null;
  const outcomeId = job.outcome?.id ?? null;
  const shownResult = step?.step === "done";
  // The result is announced and the cursor goes to it (the button that was pressed may have changed).
  useEffect(() => {
    if (outcomeId !== null && shownResult) resultRef.current?.focus();
  }, [outcomeId, shownResult]);

  if (originMs !== null) {
    return (
      <WorkingState aria-live="polite">
        <p>{JOB_STATUS}</p>
        {/* Not announced every second; the line above is what a screen reader hears. */}
        <p aria-live="off">Elapsed: {elapsedText((now - originMs) / 1000)}</p>
        <p className="text-sm text-muted-foreground">{JOB_LEAVE_NOTE}</p>
      </WorkingState>
    );
  }
  if (step?.step === "done") {
    return (
      <Note ref={resultRef} tabIndex={-1} role="status">
        {generatedResult(realMode, step.version)}
      </Note>
    );
  }
  if (step?.step === "error") {
    return (
      <Note tone="danger" role="alert">
        {step.message}
      </Note>
    );
  }
  return null;
}

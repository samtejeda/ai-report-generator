"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Note } from "@/components/ui/note";
import { FinalizeBlockedDialog } from "@/components/reports/finalize-blocked-dialog";
import { useGenerationRunning } from "@/components/reports/generation-context";
import { useConfirm } from "@/components/ui/use-confirm";
import { checkBeforeFinalize } from "@/lib/reports/finalize-check";
import { CONFIRM } from "@/lib/ui/confirm-messages";
import { unsavedStore } from "@/lib/ui/unsaved-store";
import { useResetWhenHidden } from "@/lib/ui/reset-when-hidden";

// Shown only when the report is "generated"; the server refuses any other state with a 409.
export function FinalizeButton({ reportId }: { reportId: string }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // The route refuses a finalize while a generation is running; do not offer it.
  const generationRunning = useGenerationRunning();
  const [blocked, setBlocked] = useState<{ titles: string[]; firstKey: string } | null>(null);
  const confirm = useConfirm(CONFIRM.finalizeReport);
  // The popup is a message, not a draft: let go of it when Next hides the page.
  useResetWhenHidden(() => {
    setMessage(null);
    setBlocked(null);
    confirm.close();
  });

  async function onClick() {
    // Unsaved text would be left out and its box would disappear when the report closes, so with
    // anything unsaved nothing is asked and nothing is sent: the popup shows what is unsaved and
    // the one way forward is to go back and save. The server cannot know what is typed in a box.
    const check = checkBeforeFinalize(unsavedStore.getSnapshot());
    if (check.action === "blocked") return setBlocked({ titles: check.titles, firstKey: check.firstKey });
    confirm.ask(() => void finalize());
  }

  async function finalize() {
    setPending(true);
    setMessage(null);
    const res = await fetch(`/api/reports/${reportId}/finalize`, { method: "POST" }).catch(() => null);
    setPending(false);
    if (res?.ok) return router.refresh();
    setMessage(res?.status === 409 ? "This report cannot be finalized in its current state." : "The report could not be finalized.");
  }

  return (
    <div className="flex flex-col gap-2">
      <Button type="button" onClick={onClick} disabled={pending || generationRunning}>
        Finalize report
      </Button>
      {message ? (
        <Note tone="danger" role="alert">
          {message}
        </Note>
      ) : null}
      {confirm.dialog}
      <FinalizeBlockedDialog blocked={blocked} onClose={() => setBlocked(null)} />
    </div>
  );
}

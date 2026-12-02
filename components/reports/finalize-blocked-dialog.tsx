"use client";

import { useEffect, useRef } from "react";
import { UnsavedList } from "@/components/unsaved/unsaved-list";
import { focusSectionBox } from "@/components/unsaved/focus-section-box";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { FINALIZE_BLOCKED_HEADING, FINALIZE_BLOCKED_NEXT, finalizeBlockedIntro, GO_BACK_BUTTON } from "@/lib/reports/finalize-check";

// Shown when Finalize is pressed with unsaved changes (lib/reports/finalize-check.ts), on the shared
// Dialog: focus is held inside it, the page behind is inert, and Esc closes it. It has ONE way
// forward, "Go back and save", which is also what Esc does; there is no "finalize anyway". On close
// the cursor goes to the first unsaved box (after closing, or the browser's own focus restoration
// would win).
export function FinalizeBlockedDialog({ blocked, onClose }: { blocked: { titles: string[]; firstKey: string } | null; onClose: () => void }) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const lastKey = useRef<string | null>(null);
  useEffect(() => {
    if (blocked) lastKey.current = blocked.firstKey;
  }, [blocked]);

  return (
    <Dialog
      open={blocked !== null}
      heading={FINALIZE_BLOCKED_HEADING}
      onDismiss={onClose}
      afterClose={() => {
        const key = lastKey.current;
        if (key) focusSectionBox(key);
      }}
      initialFocus={buttonRef}
    >
      {blocked ? <UnsavedList intro={finalizeBlockedIntro(blocked.titles.length)} titles={blocked.titles} /> : null}
      <p>{FINALIZE_BLOCKED_NEXT}</p>
      <div>
        <Button ref={buttonRef} type="button" onClick={onClose}>
          {GO_BACK_BUTTON}
        </Button>
      </div>
    </Dialog>
  );
}

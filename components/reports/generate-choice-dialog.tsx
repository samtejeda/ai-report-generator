"use client";

import { useRef, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";

// The three questions Generate can ask (thin notes, replace a person's text, unsaved text elsewhere)
// and the one block, on the shared Dialog (components/ui/dialog.tsx): focus is held inside and the
// page behind is inert; the SAFE button has focus when it opens (and is the main button); Esc does
// the same as the safe button. The other choice, when there is one, is the second, quiet button.
// `afterSafeClose` runs after the dialog has closed from the safe choice or Esc (the browser would
// restore focus to the opener and win otherwise): the caller puts the cursor in the notes box or
// the first unsaved box. It does not run when the other choice closes the dialog.
export function GenerateChoiceDialog({
  open,
  heading,
  children,
  safeLabel,
  onSafe,
  otherLabel,
  onOther,
  afterSafeClose,
}: {
  open: boolean;
  heading: string;
  children: ReactNode;
  safeLabel: string;
  onSafe: () => void;
  otherLabel?: string;
  onOther?: () => void;
  afterSafeClose?: () => void;
}) {
  const safeRef = useRef<HTMLButtonElement>(null);
  const safeChosen = useRef(false);
  function safe() {
    safeChosen.current = true;
    onSafe();
  }
  function afterClose() {
    if (!safeChosen.current) return;
    safeChosen.current = false;
    afterSafeClose?.();
  }
  return (
    <Dialog open={open} heading={heading} onDismiss={safe} afterClose={afterClose} initialFocus={safeRef}>
      {children}
      <div className="flex flex-wrap gap-2">
        <Button ref={safeRef} type="button" onClick={safe}>
          {safeLabel}
        </Button>
        {otherLabel && onOther ? (
          <Button type="button" variant="secondary" onClick={onOther}>
            {otherLabel}
          </Button>
        ) : null}
      </div>
    </Dialog>
  );
}

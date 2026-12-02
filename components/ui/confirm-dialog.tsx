"use client";

import { useRef } from "react";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import type { ConfirmText } from "@/lib/ui/confirm-messages";

// A question with two answers. Cancel is first in the order, has the focus when it opens and is
// what Esc does; the confirm button is the only way forward. A destructive question gets the
// destructive button (danger text and border, never a filled red) and Cancel stays plain; any
// other gets the one main button for the confirm.
export function ConfirmDialog({
  open,
  text,
  destructive = false,
  onCancel,
  onConfirm,
  afterCancelClose,
}: {
  open: boolean;
  text: ConfirmText;
  destructive?: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  afterCancelClose?: () => void;
}) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const cancelled = useRef(false);
  // Cancel and Esc are the same answer; only they run afterCancelClose (not the confirm path).
  function cancel() {
    cancelled.current = true;
    onCancel();
  }
  function afterClose() {
    if (!cancelled.current) return;
    cancelled.current = false;
    afterCancelClose?.();
  }
  return (
    <Dialog open={open} heading={text.heading} onDismiss={cancel} afterClose={afterClose} initialFocus={cancelRef}>
      {text.body ? <p>{text.body}</p> : null}
      <div className="flex flex-wrap gap-2">
        <Button ref={cancelRef} type="button" variant="secondary" onClick={cancel}>
          {text.cancel}
        </Button>
        <Button type="button" variant={destructive ? "destructive" : "default"} onClick={onConfirm}>
          {text.confirm}
        </Button>
      </div>
    </Dialog>
  );
}

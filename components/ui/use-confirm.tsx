"use client";

import { useCallback, useState, type ReactNode } from "react";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import type { ConfirmText } from "@/lib/ui/confirm-messages";

// The call site's side of a confirmation:
//   const confirm = useConfirm(CONFIRM.deleteClient, { destructive: true });
//   onClick={() => confirm.ask(() => void remove())}
//   {confirm.dialog}
// `ask` opens the question; only the confirm button runs the action it was given, after the dialog
// has closed. Cancel and Esc run nothing. `close` is for useResetWhenHidden: a question is a
// message, not a draft, so it is let go of when Next hides the page.
export function useConfirm(
  text: ConfirmText,
  options: { destructive?: boolean; afterCancelClose?: () => void } = {},
): { ask: (run: () => void) => void; close: () => void; dialog: ReactNode } {
  const [pending, setPending] = useState<{ run: () => void } | null>(null);
  const ask = useCallback((run: () => void) => setPending({ run }), []);
  const close = useCallback(() => setPending(null), []);
  const dialog = (
    <ConfirmDialog
      open={pending !== null}
      text={text}
      destructive={options.destructive}
      onCancel={close}
      onConfirm={() => {
        const action = pending;
        setPending(null);
        action?.run();
      }}
      afterCancelClose={options.afterCancelClose}
    />
  );
  return { ask, close, dialog };
}

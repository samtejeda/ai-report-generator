"use client";

import { useEffect, useId, useLayoutEffect, useRef, type ReactNode, type RefObject } from "react";

// The one shared modal. A native <dialog> opened with showModal(): focus is held inside, the page
// behind is inert, and nothing is built on top of the browser's own behaviour. Esc is turned into
// onDismiss (the cancel event is stopped), so there is no way to leave except through the safe
// choice or a deliberate action button. `initialFocus` is the safe button: it has the focus when
// the dialog opens. `afterClose` runs after the dialog has closed (the browser would put the focus
// back on the opener and win otherwise), for a caller that wants the cursor somewhere else.
// Content renders only while open, so a closed dialog holds no text and no stale state.
// Tokens only (DESIGN.md): surface, line, foreground, a foreground-tinted backdrop.
export function Dialog({
  open,
  heading,
  onDismiss,
  afterClose,
  initialFocus,
  children,
}: {
  open: boolean;
  heading: string;
  onDismiss: () => void;
  afterClose?: () => void;
  initialFocus?: RefObject<HTMLElement | null>;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const latestAfter = useRef(afterClose);
  useLayoutEffect(() => {
    latestAfter.current = afterClose;
  });

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
      initialFocus?.current?.focus();
    } else if (!open && dialog.open) {
      dialog.close();
      latestAfter.current?.();
    }
  }, [open, initialFocus]);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
      className="m-auto w-[calc(100%-2rem)] max-w-md rounded-lg border border-border bg-card p-card text-foreground backdrop:bg-foreground/40"
    >
      {open ? (
        <div className="flex flex-col gap-4">
          <h2 id={headingId} className="text-xl">
            {heading}
          </h2>
          {children}
        </div>
      ) : null}
    </dialog>
  );
}

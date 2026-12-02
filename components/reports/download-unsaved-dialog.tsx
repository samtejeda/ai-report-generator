"use client";

import { useEffect, useRef } from "react";
import { focusSectionBox } from "@/components/unsaved/focus-section-box";
import { UnsavedList } from "@/components/unsaved/unsaved-list";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { DOWNLOAD_ANYWAY_BUTTON, DOWNLOAD_UNSAVED_HEADING, DOWNLOAD_UNSAVED_NEXT, downloadUnsavedIntro, GO_BACK_BUTTON } from "@/lib/reports/export-download";

// Shown when "Download Word file" is pressed with unsaved changes (lib/reports/export-download.ts),
// on the shared Dialog. TWO choices, because the file is only a copy and the report stays open:
// "Go back and save" is the default (it has focus, it is the main button, and Esc does the same) and
// puts the cursor in the first unsaved box; "Download anyway" (quiet) closes the dialog and starts
// the download.
export function DownloadUnsavedDialog({
  warn,
  onGoBack,
  onDownloadAnyway,
}: {
  warn: { titles: string[]; firstKey: string } | null;
  onGoBack: () => void;
  onDownloadAnyway: () => void;
}) {
  const goBackRef = useRef<HTMLButtonElement>(null);
  const lastKey = useRef<string | null>(null);
  // Only "Go back and save" (and Esc) moves the cursor to the unsaved box; "Download anyway" leaves focus where it was.
  const focusBoxOnClose = useRef(false);
  useEffect(() => {
    if (warn) lastKey.current = warn.firstKey;
  }, [warn]);

  function goBack() {
    focusBoxOnClose.current = true;
    onGoBack();
  }

  return (
    <Dialog
      open={warn !== null}
      heading={DOWNLOAD_UNSAVED_HEADING}
      onDismiss={goBack}
      afterClose={() => {
        const key = lastKey.current;
        if (focusBoxOnClose.current && key) focusSectionBox(key);
        focusBoxOnClose.current = false;
      }}
      initialFocus={goBackRef}
    >
      {warn ? <UnsavedList intro={downloadUnsavedIntro(warn.titles.length)} titles={warn.titles} /> : null}
      <p>{DOWNLOAD_UNSAVED_NEXT}</p>
      <div className="flex flex-wrap gap-2">
        <Button ref={goBackRef} type="button" onClick={goBack}>
          {GO_BACK_BUTTON}
        </Button>
        <Button type="button" variant="secondary" onClick={onDownloadAnyway}>
          {DOWNLOAD_ANYWAY_BUTTON}
        </Button>
      </div>
    </Dialog>
  );
}

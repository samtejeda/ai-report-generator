"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Note } from "@/components/ui/note";
import { useConfirm } from "@/components/ui/use-confirm";
import { callAdminApi } from "@/lib/admin/api-call";
import { adminErrorMessage } from "@/lib/admin/messages";
import { CONFIRM } from "@/lib/ui/confirm-messages";
import { useResetWhenHidden } from "@/lib/ui/reset-when-hidden";

// Owner only. Ends one assignment (the row stays, marked ended); the person loses that client on
// their next request. `description` is only the accessible name, e.g. "Alex Doe, Sam Client".
export function EndAssignmentButton({ assignmentId, description }: { assignmentId: string; description: string }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const confirm = useConfirm(CONFIRM.endAssignment, { destructive: true });
  useResetWhenHidden(() => {
    setMessage(null);
    confirm.close();
  });

  async function end() {
    setPending(true);
    setMessage(null);
    const result = await callAdminApi(`/api/admin/assignments/${assignmentId}`, "DELETE");
    setPending(false);
    if (!result.ok) return setMessage(adminErrorMessage("end_assignment", result.failure));
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2">
      <Button type="button" variant="secondary" onClick={() => confirm.ask(() => void end())} disabled={pending} aria-label={`End assignment: ${description}`}>
        End
      </Button>
      {confirm.dialog}
      {message ? (
        <Note tone="danger" role="alert">
          {message}
        </Note>
      ) : null}
    </div>
  );
}

"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Note } from "@/components/ui/note";
import { useConfirm } from "@/components/ui/use-confirm";
import { callAdminApi } from "@/lib/admin/api-call";
import { INVITE_RESENT_MESSAGE, INVITE_REVOKED_MESSAGE } from "@/lib/admin/invitation-view";
import { adminErrorMessage } from "@/lib/admin/messages";
import { CONFIRM } from "@/lib/ui/confirm-messages";
import { useResetWhenHidden } from "@/lib/ui/reset-when-hidden";

// Owner only: Resend (a new link and a fresh 7 days; the old link stops working) and Revoke (the link
// stops working at once) on one pending or expired invitation. The routes decide; a 409 means it was
// accepted or revoked in the meantime. The buttons say whose invitation they act on, by address, in
// their accessible name (the address is already on screen, from the server).
export function InvitationActions({ id, email }: { id: string; email: string }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const confirm = useConfirm(CONFIRM.revokeInvitation, { destructive: true });

  // Next keeps this page alive and hidden and restores its state: no stale confirmation or error.
  useResetWhenHidden(() => {
    setMessage(null);
    setStatus(null);
    confirm.close();
  });

  async function run(action: "resend_invitation" | "revoke_invitation") {
    setPending(true);
    setMessage(null);
    setStatus(null);
    const path = action === "resend_invitation" ? "resend" : "revoke";
    const result = await callAdminApi(`/api/admin/invitations/${id}/${path}`, "POST");
    setPending(false);
    if (!result.ok) return setMessage(adminErrorMessage(action, result.failure));
    setStatus(action === "resend_invitation" ? INVITE_RESENT_MESSAGE : INVITE_REVOKED_MESSAGE);
    router.refresh();
  }

  function onRevoke() {
    confirm.ask(() => void run("revoke_invitation"));
  }

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="secondary" disabled={pending} onClick={() => void run("resend_invitation")} aria-label={`Resend invitation to ${email}`}>
          Resend
        </Button>
        <Button type="button" variant="destructive" disabled={pending} onClick={onRevoke} aria-label={`Revoke invitation to ${email}`}>
          Revoke
        </Button>
      </div>
      {confirm.dialog}
      {message ? (
        <Note tone="danger" role="alert">
          {message}
        </Note>
      ) : null}
      {status ? <Note role="status">{status}</Note> : null}
    </div>
  );
}

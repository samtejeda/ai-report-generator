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

// Deactivate or reactivate one person. Shown only where the server's own rule would allow it;
// the route checks again. Deactivation ends their sessions on their next request.
export function UserActiveButton({ userId, name, active }: { userId: string; name: string; active: boolean }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const confirm = useConfirm(CONFIRM.deactivateUser, { destructive: true });
  useResetWhenHidden(() => {
    setMessage(null);
    confirm.close();
  });

  async function run() {
    setPending(true);
    setMessage(null);
    const result = await callAdminApi(`/api/admin/users/${userId}/${active ? "deactivate" : "reactivate"}`, "POST");
    setPending(false);
    if (!result.ok) return setMessage(adminErrorMessage(active ? "deactivate" : "reactivate", result.failure));
    router.refresh();
  }

  return (
    <div className="flex flex-col gap-2">
      <Button type="button" variant={active ? "destructive" : "secondary"} onClick={() => (active ? confirm.ask(() => void run()) : void run())} disabled={pending} aria-label={`${active ? "Deactivate" : "Reactivate"} ${name}`}>
        {active ? "Deactivate" : "Reactivate"}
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

"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Note } from "@/components/ui/note";
import { useConfirm } from "@/components/ui/use-confirm";
import { CONFIRM } from "@/lib/ui/confirm-messages";
import { useResetWhenHidden } from "@/lib/ui/reset-when-hidden";

// Owner only (the server refuses anyone else). Soft delete: the client disappears for everyone.
export function DeleteClientButton({ clientId }: { clientId: string }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const confirm = useConfirm(CONFIRM.deleteClient, { destructive: true });
  useResetWhenHidden(() => {
    setMessage(null);
    confirm.close();
  });

  async function remove() {
    setPending(true);
    setMessage(null);
    const res = await fetch(`/api/clients/${clientId}`, { method: "DELETE" }).catch(() => null);
    setPending(false);
    if (res?.ok) return router.push("/clients");
    setMessage("This could not be deleted.");
  }

  return (
    <div className="flex flex-col gap-2">
      <Button type="button" variant="destructive" onClick={() => confirm.ask(() => void remove())} disabled={pending}>
        Delete client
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

"use client";

import { useRouter } from "next/navigation";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/field";
import { Note } from "@/components/ui/note";
import { useConfirm } from "@/components/ui/use-confirm";
import { callAdminApi } from "@/lib/admin/api-call";
import { adminErrorMessage } from "@/lib/admin/messages";
import { CONFIRM } from "@/lib/ui/confirm-messages";
import { useResetWhenHidden } from "@/lib/ui/reset-when-hidden";

// Shown only where the server's own rule would allow a role change (lib/admin/user-actions.ts);
// the route checks again and is the gate. The new role applies on the person's next request.
export function ChangeRoleForm({ userId, name, currentRole, roles }: { userId: string; name: string; currentRole: string; roles: readonly string[] }) {
  const router = useRouter();
  const [selected, setSelected] = useState(currentRole);
  const [message, setMessage] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [pending, setPending] = useState(false);
  const makeOwner = useConfirm(CONFIRM.makeOwner);
  const removeOwner = useConfirm(CONFIRM.removeOwner, { destructive: true });
  useResetWhenHidden(() => {
    setMessage(null);
    setDone(false);
    makeOwner.close();
    removeOwner.close();
  });

  // The same two questions as before, in the same order, one dialog at a time: "make an owner"
  // when the new role is owner, then "remove owner access" when the current role is owner.
  // Cancel or Esc on either stops everything and nothing is sent.
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const afterFirst = () => (currentRole === "owner" ? removeOwner.ask(() => void change()) : void change());
    if (selected === "owner") makeOwner.ask(afterFirst);
    else afterFirst();
  }

  async function change() {
    setPending(true);
    setMessage(null);
    setDone(false);
    const result = await callAdminApi(`/api/admin/users/${userId}`, "PATCH", { role: selected });
    setPending(false);
    if (!result.ok) return setMessage(adminErrorMessage("change_role", result.failure));
    setDone(true);
    router.refresh();
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-2 text-sm font-medium">
          Role
          <select
            value={selected}
            onChange={(e) => {
              setSelected(e.target.value);
              setDone(false);
            }}
            aria-label={`Role for ${name}`}
            className={`${fieldClass} w-auto`}
          >
            {roles.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <Button type="submit" variant="secondary" disabled={pending || selected === currentRole} aria-label={`Change role of ${name}`}>
          Change role
        </Button>
      </div>
      {makeOwner.dialog}
      {removeOwner.dialog}
      {message ? (
        <Note tone="danger" role="alert">
          {message}
        </Note>
      ) : null}
      {done ? <Note role="status">Role changed.</Note> : null}
    </form>
  );
}

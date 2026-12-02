import { ChangeRoleForm } from "@/components/admin/change-role-form";
import { ResetMfaButton } from "@/components/admin/reset-mfa-button";
import { UserActiveButton } from "@/components/admin/user-active-button";
import { Card } from "@/components/ui/card";
import { Chip } from "@/components/ui/chip";
import { userActionsFor } from "@/lib/admin/user-actions";
import type { SessionContext } from "@/lib/auth/session";
import type { UserView } from "@/lib/db/user-admin";
import { USER_ROLES } from "@/lib/db/schema/users";

// One person on the owner's people screen (server component). The buttons shown come from the
// server's own who-may-change-whom rule; the routes re-check every action. A card per person: the
// name, four labelled facts (label muted, value beside it from 640 px, stacked on a phone) and the
// actions under a thin line.
export function UserRow({ actor, user }: { actor: SessionContext; user: UserView }) {
  const actions = userActionsFor(actor, user);
  // Asked as if an authenticator were enrolled, so the button (and the confirmation after a reset)
  // stays mounted once the reset clears the flag; it is disabled when there is nothing to reset.
  const mayReset = userActionsFor(actor, { ...user, mfaEnabled: true }).resetMfa;
  const anyAction = actions.changeRole || actions.deactivate || actions.reactivate || mayReset;
  return (
    <li>
      <Card className="flex flex-col gap-4">
        <p className="text-lg font-medium">
          {user.displayName}
          {actions.isSelf ? " (you)" : ""}
        </p>
        <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[9rem_1fr]">
          <dt className="text-muted-foreground">Email:</dt>
          <dd className="mb-2 break-all sm:mb-0">{user.email}</dd>
          <dt className="text-muted-foreground">Role:</dt>
          <dd className="mb-2 sm:mb-0">{user.role}</dd>
          <dt className="text-muted-foreground">Status:</dt>
          <dd className="mb-2 sm:mb-0">{user.active ? "Active" : <Chip tone="warn">Deactivated</Chip>}</dd>
          <dt className="text-muted-foreground">Authenticator:</dt>
          <dd>{user.mfaEnabled ? "On" : "Not set up"}</dd>
        </dl>
        {anyAction ? (
          <div className="flex flex-col gap-3 border-t border-border pt-4">
            {actions.changeRole ? <ChangeRoleForm userId={user.id} name={user.displayName} currentRole={user.role} roles={USER_ROLES} /> : null}
            {actions.deactivate || actions.reactivate ? <UserActiveButton userId={user.id} name={user.displayName} active={user.active} /> : null}
            {mayReset ? <ResetMfaButton userId={user.id} name={user.displayName} enrolled={user.mfaEnabled} /> : null}
          </div>
        ) : null}
      </Card>
    </li>
  );
}

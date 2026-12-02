import { InvitationActions } from "@/components/admin/invitation-actions";
import { LocalTime } from "@/components/reports/local-time";
import { Card } from "@/components/ui/card";
import { Chip } from "@/components/ui/chip";
import { invitationActionsFor, STATUS_LABEL } from "@/lib/admin/invitation-view";
import { invitationStatusTone } from "@/lib/admin/invitation-tone";
import type { InvitationView } from "@/lib/db/invitation-admin";

// One invitation on the owner's screen (server component). It shows an address, a status and times,
// never a token (the screen never has one). The buttons shown come from invitationActionsFor; the
// routes re-check every action. The status is a chip with its word; the colour only supports it.
export function InvitationRow({ invitation }: { invitation: InvitationView }) {
  const actions = invitationActionsFor(invitation.status);
  return (
    <li>
      <Card className="flex flex-col gap-4">
        <p className="break-all text-lg font-medium">{invitation.email}</p>
        <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[9rem_1fr]">
          <dt className="text-muted-foreground">Status:</dt>
          <dd className="mb-2 sm:mb-0">
            <Chip tone={invitationStatusTone(invitation.status)}>{STATUS_LABEL[invitation.status]}</Chip>
          </dd>
          <dt className="text-muted-foreground">Created:</dt>
          <dd className={actions.resend ? "mb-2 sm:mb-0" : undefined}>
            <LocalTime iso={invitation.createdAt} />
          </dd>
          {actions.resend ? (
            <>
              <dt className="text-muted-foreground">{invitation.status === "expired" ? "Expired:" : "Expires:"}</dt>
              <dd>
                <LocalTime iso={invitation.expiresAt} />
              </dd>
            </>
          ) : null}
        </dl>
        {actions.resend || actions.revoke ? (
          <div className="border-t border-border pt-4">
            <InvitationActions id={invitation.id} email={invitation.email} />
          </div>
        ) : null}
      </Card>
    </li>
  );
}

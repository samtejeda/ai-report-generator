import type { Metadata } from "next";
import { Suspense } from "react";
import { InvitationRow } from "@/components/admin/invitation-row";
import { InviteForm } from "@/components/admin/invite-form";
import { Card } from "@/components/ui/card";
import { Page } from "@/components/ui/page";
import { collectPages } from "@/lib/admin/collect-pages";
import { requireRole } from "@/lib/auth/guard";
import { listInvitations } from "@/lib/db/invitation-admin";

export const metadata: Metadata = { title: "Invitations", robots: { index: false } };

// Layer 3: the page checks the role itself, then reads only this
// practice's invitations (tenantDb). The list is ids, addresses, statuses and times: never a token.
async function Invitations() {
  const session = await requireRole("owner");
  const { items, truncated } = await collectPages((offset, limit) => listInvitations(session, { offset, limit }));
  return (
    <>
      <Card>
        <InviteForm />
      </Card>
      <h2 className="text-xl">Invitations</h2>
      {items.length === 0 ? (
        <p>No invitations yet.</p>
      ) : (
        <ul className="flex flex-col gap-card">
          {items.map((invitation) => (
            <InvitationRow key={invitation.id} invitation={invitation} />
          ))}
        </ul>
      )}
      {truncated ? <p className="text-muted-foreground">Showing the newest {items.length} invitations.</p> : null}
    </>
  );
}

export default function InvitationsPage() {
  return (
    <Page title="Invite an associate" back={{ href: "/admin", label: "Back to practice" }}>
      <Suspense fallback={<p className="text-muted-foreground">Loading…</p>}>
        <Invitations />
      </Suspense>
    </Page>
  );
}

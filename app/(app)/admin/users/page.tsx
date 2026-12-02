import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { UserRow } from "@/components/admin/user-row";
import { linkClass } from "@/components/ui/link-style";
import { Page } from "@/components/ui/page";
import { collectPages } from "@/lib/admin/collect-pages";
import { requireRole } from "@/lib/auth/guard";
import { listUsers } from "@/lib/db/user-admin";

export const metadata: Metadata = { title: "People", robots: { index: false } };

// Layer 3: the page checks the role itself, then reads only this
// practice's people (tenantDb). Deactivated people are listed so they can be reactivated.
async function People() {
  const session = await requireRole("owner");
  const { items, truncated } = await collectPages((offset, limit) => listUsers(session, { offset, limit }));
  return (
    <>
      <ul className="flex flex-col gap-card">
        {items.map((u) => (
          <UserRow key={u.id} actor={session} user={u} />
        ))}
      </ul>
      {truncated ? <p className="text-muted-foreground">Showing the first {items.length} people.</p> : null}
    </>
  );
}

export default function UsersPage() {
  return (
    <Page title="People" back={{ href: "/admin", label: "Back to practice" }}>
      <Link href="/admin/invitations" className={`${linkClass} self-start`}>
        Invite an associate
      </Link>
      <Suspense fallback={<p className="text-muted-foreground">Loading…</p>}>
        <People />
      </Suspense>
    </Page>
  );
}

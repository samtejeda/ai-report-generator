import type { Metadata } from "next";
import Link from "next/link";
import { Suspense } from "react";
import { Card } from "@/components/ui/card";
import { Page } from "@/components/ui/page";
import { buttonVariants } from "@/components/ui/button";
import { linkClass } from "@/components/ui/link-style";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/guard";
import { canWriteClients } from "@/lib/auth/permissions";
import { listClients } from "@/lib/db/client-access";

export const metadata: Metadata = { title: "Clients", robots: { index: false } };

// Layer 3: the page checks the
// role itself, then reads through the query that only returns clients this caller may see.
async function ClientList() {
  const session = await requireRole("owner", "associate", "admin");
  const clients = await listClients(session);
  await audit(
    { organizationId: session.organizationId, actorUserId: session.userId },
    { action: "client.listed", resourceType: "client", metadata: { role: session.role } },
  );
  // The link is a convenience for roles that may create; the route and the page refuse everyone else.
  const newLink = canWriteClients(session.role) ? (
    <Link href="/clients/new" className={`${buttonVariants()} self-start`}>
      New client
    </Link>
  ) : null;
  if (clients.length === 0) {
    return (
      <>
        {newLink}
        <p>No clients to show.</p>
      </>
    );
  }
  // One card, one row per client: stacked, never a table, so it reads at 375 px.
  return (
    <>
      {newLink}
      <Card className="p-0">
        <ul className="divide-y divide-border">
          {clients.map((c) => (
            <li key={c.id} className="flex flex-wrap items-baseline gap-x-2 px-card py-3">
              <Link href={`/clients/${c.id}`} className={linkClass}>
                {c.displayName}
              </Link>
              {c.gradeLevel ? <span className="text-muted-foreground">{`, grade ${c.gradeLevel}`}</span> : null}
            </li>
          ))}
        </ul>
      </Card>
    </>
  );
}

export default function ClientsPage() {
  return (
    <Page title="Clients">
      <Suspense fallback={<p className="text-muted-foreground">Loading…</p>}>
        <ClientList />
      </Suspense>
    </Page>
  );
}

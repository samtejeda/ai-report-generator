import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { ClientForm } from "@/components/clients/client-form";
import { DeleteClientButton } from "@/components/clients/delete-client-button";
import { NewReportButton } from "@/components/reports/new-report-button";
import { Card } from "@/components/ui/card";
import { Chip } from "@/components/ui/chip";
import { linkClass } from "@/components/ui/link-style";
import { Page } from "@/components/ui/page";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/guard";
import { canWriteClients, REPORT_WRITE_ROLES } from "@/lib/auth/permissions";
import { getClient } from "@/lib/db/client-access";
import { listReports } from "@/lib/db/report-access";
import { reportStatusTone } from "@/lib/ui/status-tone";

export const metadata: Metadata = { title: "Client", robots: { index: false } };

// One client, if this caller may see it (the query decides; anything else is the 404 page, the same
// for a client in another practice, one not assigned, and one that does not exist). The owner and
// an associate with the client assigned get the edit form; an admin with a grant reads only.
async function ClientDetail({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireRole("owner", "associate", "admin");
  const { id } = await params;
  const client = await getClient(session, id);
  if (!client) notFound();
  const canWriteReports = (REPORT_WRITE_ROLES as readonly string[]).includes(session.role);
  await audit(
    { organizationId: session.organizationId, actorUserId: session.userId },
    { action: "client.viewed", resourceType: "client", resourceId: client.id, metadata: { role: session.role } },
  );
  const reports = await listReports(session, { clientId: client.id, limit: 100 });
  await audit(
    { organizationId: session.organizationId, actorUserId: session.userId },
    { action: "report.listed", resourceType: "report", metadata: { role: session.role } },
  );
  const reportsBlock = (
    <Card className="flex flex-col gap-4">
      <h2 className="text-xl">Reports</h2>
      {reports.length === 0 ? <p>No reports yet.</p> : null}
      <ul className="flex flex-col divide-y divide-border">
        {reports.map((r) => (
          <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 first:pt-0">
            <Link href={`/reports/${r.id}`} className={linkClass}>
              {new Date(r.createdAt).toLocaleDateString()}
            </Link>
            <Chip tone={reportStatusTone(r.status)}>{r.status}</Chip>
          </li>
        ))}
      </ul>
      {canWriteReports ? <NewReportButton clientId={client.id} /> : null}
    </Card>
  );
  if (!canWriteClients(session.role)) {
    return (
      <>
        <Card>
          <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[10rem_1fr]">
            <dt className="font-medium">Display name</dt>
            <dd className="mb-2 sm:mb-0">{client.displayName}</dd>
            <dt className="font-medium">Date of birth</dt>
            <dd className="mb-2 sm:mb-0">{client.dateOfBirth ?? "—"}</dd>
            <dt className="font-medium">Grade level</dt>
            <dd className="mb-2 sm:mb-0">{client.gradeLevel ?? "—"}</dd>
            <dt className="font-medium">External ID</dt>
            <dd>{client.externalId ?? "—"}</dd>
          </dl>
        </Card>
        {reportsBlock}
      </>
    );
  }
  return (
    <>
      <Card>
        <ClientForm
          clientId={client.id}
          initial={{
            displayName: client.displayName,
            dateOfBirth: client.dateOfBirth ?? "",
            gradeLevel: client.gradeLevel ?? "",
            externalId: client.externalId ?? "",
          }}
        />
      </Card>
      {reportsBlock}
      {session.role === "owner" ? (
        <div className="border-t border-border pt-card">
          <DeleteClientButton clientId={client.id} />
        </div>
      ) : null}
    </>
  );
}

export default function ClientPage({ params }: PageProps<"/clients/[id]">) {
  return (
    <Page title="Client" back={{ href: "/clients", label: "Back to clients" }}>
      <Suspense fallback={<p className="text-muted-foreground">Loading…</p>}>
        <ClientDetail params={params} />
      </Suspense>
    </Page>
  );
}

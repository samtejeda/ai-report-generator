import type { Metadata } from "next";
import { GuardedLink } from "@/components/unsaved/guarded-link";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { DownloadButton } from "@/components/reports/download-button";
import { GenerateNotesBox } from "@/components/reports/generate-notes-box";
import { GenerationProvider } from "@/components/reports/generation-context";
import { GenerationJobStatus } from "@/components/reports/generation-job-status";
import { FinalizeButton } from "@/components/reports/finalize-button";
import { LocalTime } from "@/components/reports/local-time";
import { UnsavedSummary } from "@/components/unsaved/unsaved-summary";
import { Card } from "@/components/ui/card";
import { Chip } from "@/components/ui/chip";
import { linkClass } from "@/components/ui/link-style";
import { Note } from "@/components/ui/note";
import { Page } from "@/components/ui/page";
import { WorkingState } from "@/components/ui/working-state";
import { SectionEditor } from "@/components/reports/section-editor";
import { audit } from "@/lib/audit";
import { requireRole } from "@/lib/auth/guard";
import { REPORT_WRITE_ROLES } from "@/lib/auth/permissions";
import { getReportDetail } from "@/lib/db/report-access";
import { getEnv } from "@/lib/env";
import { canOfferExport } from "@/lib/reports/export-download";
import { generateOffer, isModelText } from "@/lib/reports/generate-control";
import { reportErrorNote, reportGeneratingNote } from "@/lib/reports/generate-messages";
import { isEditable } from "@/lib/reports/status";
import { reportStatusTone } from "@/lib/ui/status-tone";

export const metadata: Metadata = { title: "Report", robots: { index: false } };

// One report, if the caller may see its client (the query decides; anything else is the 404 page,
// the same for another practice's report, one not assigned, and one that does not exist). Owner and
// associate can edit sections while the report is open; an admin with a grant reads only.
async function ReportDetail({ params }: { params: Promise<{ id: string }> }) {
  const session = await requireRole("owner", "associate", "admin");
  const { id } = await params;
  const report = await getReportDetail(session, id);
  if (!report) notFound();
  await audit(
    { organizationId: session.organizationId, actorUserId: session.userId },
    { action: "report.viewed", resourceType: "report", resourceId: report.id, metadata: { role: session.role } },
  );
  const canWrite = (REPORT_WRITE_ROLES as readonly string[]).includes(session.role);
  const editable = canWrite && isEditable(report.status);
  // Only a plain boolean reaches the browser: which wording to use. Never the endpoint or a model name.
  const realMode = getEnv().INFERENCE_MODE === "real";
  const offers = report.sections.map((s) => generateOffer({ canWrite, status: report.status, type: s.type, version: s.version }));
  const anyOffer = offers.some((o) => o !== null);
  const offerExport = canOfferExport(session.role);
  const offerFinalize = canWrite && report.status === "generated";
  const body = (
    <>
      {/* Real mode: the stored session notes. Editable while something can be generated; on a finalized report read-only and empty (the server keeps none). An admin never gets it. */}
      {realMode && canWrite && anyOffer ? <GenerateNotesBox /> : null}
      {realMode && canWrite && report.status === "finalized" ? <GenerateNotesBox finalized /> : null}
      {report.sections.map((s, i) => (
        <SectionEditor
          key={s.id}
          reportId={report.id}
          sectionId={s.id}
          title={s.title}
          position={s.position}
          initialText={s.text}
          initialVersion={s.version}
          editable={editable}
          offer={offers[i]}
          realMode={realMode}
          isModelText={isModelText(s.editType)}
          flags={s.flags}
          editType={s.editType}
          authorName={s.authorName}
          editedAt={s.editedAt}
        />
      ))}
      {offerExport || offerFinalize ? (
        <Card className="flex flex-col gap-4">
          {offerExport ? <DownloadButton reportId={report.id} status={report.status} /> : null}
          {offerFinalize ? <FinalizeButton reportId={report.id} /> : null}
        </Card>
      ) : null}
    </>
  );
  return (
    <>
      <GuardedLink href={`/clients/${report.clientId}`} className={`${linkClass} self-start`}>
        Back to the client
      </GuardedLink>
      <UnsavedSummary />
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1">
        Status: <Chip tone={reportStatusTone(report.status)}>{report.status}</Chip>
        {report.finalizedAt ? (
          <span className="text-muted-foreground">
            (finalized <LocalTime iso={report.finalizedAt} />)
          </span>
        ) : null}
      </p>
      {report.status === "generating" ? <WorkingState>{reportGeneratingNote(realMode)}</WorkingState> : null}
      {report.status === "error" && canWrite ? (
        <Note tone="danger" role="note">
          {reportErrorNote(realMode)}
        </Note>
      ) : null}
      {/* The notes and the "a run is in flight" state exist only for a person who can write: an admin's page has no provider and no controls. */}
      {canWrite ? (
        <GenerationProvider key={report.id} reportId={report.id} realMode={realMode} finalized={report.status === "finalized"}>
          {/* Async generation (only when the server runs with GENERATION_ASYNC=on): "Generating…" and how a run ended. Empty otherwise. */}
          <GenerationJobStatus />
          {body}
        </GenerationProvider>
      ) : (
        body
      )}
    </>
  );
}

export default function ReportPage({ params }: PageProps<"/reports/[id]">) {
  return (
    <Page title="Report">
      <Suspense fallback={<p className="text-muted-foreground">Loading…</p>}>
        <ReportDetail params={params} />
      </Suspense>
    </Page>
  );
}

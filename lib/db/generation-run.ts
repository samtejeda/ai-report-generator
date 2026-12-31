import { and, eq } from "drizzle-orm";
import type { SessionContext } from "@/lib/auth/session";
import { REPORT_WRITE_ROLES } from "@/lib/auth/permissions";
import { configKeyMatches } from "@/lib/reports/job-config-key";
import type { ClaimedJob, JobFailureCode } from "./generation-jobs";
import { reportVisibilityFilter } from "./report-access";
import { checkGenerationRequest, type PrecheckResult } from "./report-generate-pipeline";
import { reportNotes, reports, users } from "./schema";
import { tenantDb, type TenantContext } from "./tenant";

/**
 * The runner's two database reads at the start of a run (lib/reports/generation-runner.ts; docs/ASYNC-GENERATION.md,
 * section 5). The runner has no browser session: it asks the database who the requester is NOW and whether the request
 * is still allowed, and ends the job without calling any model if not. Everything goes through `tenantDb`, so the
 * practice filter and row-level security apply, and a job id from another practice finds nothing.
 */

type Db = Parameters<typeof tenantDb>[1];

/**
 * The requester as they are now: role and active flag read from the database, never from the job and never
 * remembered from enqueue. Null when the person is gone (deactivated or removed) or their role may no longer write
 * a report (an admin never generates, Sam 2026-10-21). `signedInAt` is the epoch on purpose: there was no sign-in
 * in this run, so anything that asks for a recent one refuses.
 */
export async function resolveRunSession(ctx: TenantContext, userId: string, db?: Db): Promise<SessionContext | null> {
  const [user] = await tenantDb(ctx, db).find(users, { where: eq(users.id, userId), limit: 1 }); // soft-deleted (deactivated) rows are hidden
  if (!user || !(REPORT_WRITE_ROLES as readonly string[]).includes(user.role)) return null;
  return { userId: user.id, organizationId: user.organizationId, role: user.role, signedInAt: new Date(0) };
}

/** What a run needs once its request has been re-checked. `template` is null in stub mode (no client data is sent, so none is needed). */
export type CheckedJobRequest = Omit<Extract<PrecheckResult, { ok: true }>, "ok" | "template"> & { template: { id: string; slug: string } | null };

export type RevalidatedRequest =
  | { ok: true; request: CheckedJobRequest }
  /** The request ends as a failed job with this code. */
  | { ok: false; kind: "fail"; code: JobFailureCode }
  /** The section's current text is a person's own edit and the job did not say `replaceEdited`: succeeded, `needs_confirmation_edited`, nothing changed. */
  | { ok: false; kind: "edited_text" };

/**
 * The same checks the sync precheck and the enqueue make (`checkGenerationRequest`), made again at run time for the
 * person the job names, WITHOUT the limits and the started row (the enqueue wrote and counted that). Answers:
 *   not visible to the requester any more (grant lost, client or report deleted, section gone) -> access_ended
 *   finalized                                                                                  -> access_ended
 *   configuration changed since the enqueue (endpoint or model_config)                         -> config_changed
 *   endpoint or models no longer usable                                                        -> invalid_config
 *   the section moved on, the report is busy or not generatable, or the notes were deleted     -> stale
 * The endpoint and models returned are the ones of THIS read, compared with the job's `config_key` in the same
 * transaction, so what is verified is what is used. Reclaiming an abandoned earlier run of the report (a write) is
 * part of the shared check, as it is for the sync route.
 */
export async function revalidateJobRequest(session: SessionContext, job: Pick<ClaimedJob, "reportId" | "sectionId" | "baseVersion" | "replaceEdited" | "mode" | "configKey">, db?: Db): Promise<RevalidatedRequest> {
  const visible = reportVisibilityFilter(session);
  if (visible === null) return { ok: false, kind: "fail", code: "access_ended" };
  return tenantDb({ organizationId: session.organizationId }, db).transaction(async (t): Promise<RevalidatedRequest> => {
    const checked = await checkGenerationRequest(t, session, visible, {
      reportId: job.reportId,
      sectionId: job.sectionId,
      baseVersion: job.baseVersion,
      replaceEdited: job.replaceEdited,
      mode: job.mode,
      // Existence only: the runner reads the text itself, outside this transaction.
      notesAvailable: async (tx, reportId) => (await tx.find(reportNotes, { where: eq(reportNotes.reportId, reportId), columns: ["id"], limit: 1 })).length > 0,
    });
    if (!checked.ok) {
      switch (checked.reason) {
        case "not_found":
          return { ok: false, kind: "fail", code: "access_ended" };
        case "not_configured":
          // The endpoint is unset, off the allow-list or the model_config is unusable now (a change since the enqueue was already answered by the runner's verifyJobConfig).
          return { ok: false, kind: "fail", code: "invalid_config" };
        case "not_generatable": {
          const [report] = await t.find(reports, { where: and(eq(reports.id, job.reportId), visible), limit: 1 });
          return { ok: false, kind: "fail", code: report?.status === "finalized" ? "access_ended" : "stale" };
        }
        case "notes_missing":
          return { ok: false, kind: "fail", code: "stale" };
        case "edited_text":
          return { ok: false, kind: "edited_text" };
      }
    }
    if (!configKeyMatches(job.configKey, checked.organization.inferenceEndpoint, checked.organization.modelConfig)) return { ok: false, kind: "fail", code: "config_changed" };
    return {
      ok: true,
      request: {
        baseUrl: checked.baseUrl,
        models: checked.models,
        template: checked.template,
        methodologyPromptId: checked.report.methodologyPromptId,
        sectionKey: checked.section.sectionKey,
        status: checked.status,
      },
    };
  });
}

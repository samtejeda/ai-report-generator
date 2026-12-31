import { z } from "zod";
import { audit } from "@/lib/audit";
import type { SessionContext } from "@/lib/auth/session";
import {
  claimJob,
  failJob,
  finishJob,
  heartbeatJob,
  verifyJobConfig,
  type ClaimedJob,
  type JobFailureCode,
  type JobFlag,
  type JobMissingField,
  type JobResult,
} from "@/lib/db/generation-jobs";
import { resolveRunSession, revalidateJobRequest, type CheckedJobRequest } from "@/lib/db/generation-run";
import { claimAtProceed } from "@/lib/db/report-generate-pipeline";
import { readReportNotes } from "@/lib/db/report-notes";
import { JOB_FLAGS, JOB_MISSING_FIELDS } from "@/lib/db/schema";
import type { TenantContext } from "@/lib/db/tenant";
import { runPipelineBody, type PipelineRunOutcome } from "./generate-pipeline";
import { completeStubGeneration } from "./generate-section";
import { JOB_HEARTBEAT_INTERVAL_MS } from "./generation-limits";

/**
 * The runner of async section generation (docs/ASYNC-GENERATION.md, slice 4 of 7): carries out ONE queued
 * `generate_section` job. `runGenerationJob(jobId, organizationId)` is plain async code with no request scope, so a
 * test (or the route slice, inside `after()`) calls it directly. Nothing in the app calls it yet.
 *
 * What it does, in this order, each step failing closed (the job ends `failed` with a code from the closed list, the
 * report is never left `generating`, and no model is called):
 *   1. claim       queued -> running (lib/db/generation-jobs.ts `claimJob`), which also hands over the request: ids,
 *                  flags, the requester's id and the `config_key`. A job that is not queued (taken, finished,
 *                  expired) or not in THIS practice is simply not run; a job id of another practice is "not found".
 *   2. requester   the person the job names is read from the database NOW (role and active flag). Deactivated, or a
 *                  role that cannot write a report: `access_ended`. There is no browser session; the person's
 *                  `SessionContext` is built here, with a sign-in time of the epoch so nothing "fresh" can pass.
 *   3. configuration  `verifyJobConfig`: the practice's endpoint and model_config must still hash to the job's
 *                  `config_key`: otherwise `config_changed`, no model call, no fallback to anything else.
 *   4. request     the same checks the sync route makes (visibility, the grant, a finalized or deleted report, the
 *                  section still at `baseVersion`, notes present), through the shared `checkGenerationRequest`:
 *                  `access_ended` or `stale`. The endpoint and models used are the ones of that same read.
 *   5. run         real mode: the shared body of the sync flow (`runPipelineBody`): filter, claim, extract, generate,
 *                  store. Stub mode: `claimAtProceed` then the shared stub body (`completeStubGeneration`). A job
 *                  never carries content: the notes are read from `report_notes` inside the run.
 *   6. end         `finishJob` (succeeded, with a closed result) or `failJob`.
 *
 * Thin notes: the job ends `succeeded` with `needs_confirmation_thin`, `missing` and `sensitive`; the report was not
 * touched. A confirmation is a NEW job with `confirm: true` (the same two-call contract as the sync route).
 *
 * No automatic retry at job level, and no fallback: the endpoint is read from the organization row and used for this
 * run only. Errors become closed codes; logs carry one fixed event name and a code, never an id, text or an address.
 * Audit rows (warned, generated, regenerated, failed) are written for the job's requester, with the job's id in
 * `job_id` and no request id; the `report.generation_started` row was written at enqueue and is not repeated.
 *
 * Lease clock: `heartbeat_at` is refreshed after the filter, after a fresh extraction and every
 * JOB_HEARTBEAT_INTERVAL_MS while the run goes on, so the job reclaim of the data layer never closes a live run.
 */

const uuid = z.uuid();

export type RunOutcome =
  /** Nothing was run: no such job in this practice, it was not queued, it waited past its lease (and was closed), or the database could not be reached. */
  | { ran: false; reason: "not_found" | "not_queued" | "expired" | "error" }
  | { ran: true; status: "succeeded"; resultCode: "generated" | "needs_confirmation_thin" | "needs_confirmation_edited" }
  | { ran: true; status: "failed"; failureCode: JobFailureCode }
  /** The run ended but the job row could not be written (database trouble): the lease will close it as interrupted. */
  | { ran: true; status: "left_running" };

export type RunOptions = {
  /** How often the lease clock is refreshed during a call. Defaults to JOB_HEARTBEAT_INTERVAL_MS; tests make it short. */
  heartbeatIntervalMs?: number;
};

type JobEnd = { kind: "succeeded"; result: JobResult } | { kind: "failed"; code: JobFailureCode };
const failed = (code: JobFailureCode): JobEnd => ({ kind: "failed", code });

/** One fixed event and a closed code: nothing from the job, the report, the person or the model. */
function logRun(event: "generation_run_failed" | "generation_job_not_ended", code: string) {
  console.error(JSON.stringify({ event, code }));
}

export async function runGenerationJob(jobId: string, organizationId: string, options: RunOptions = {}): Promise<RunOutcome> {
  if (!uuid.safeParse(jobId).success || !uuid.safeParse(organizationId).success) return { ran: false, reason: "not_found" };
  const ctx: TenantContext = { organizationId };

  let claimed;
  try {
    claimed = await claimJob(ctx, jobId);
  } catch {
    logRun("generation_run_failed", "claim_failed");
    return { ran: false, reason: "error" };
  }
  if (!claimed.ok) return { ran: false, reason: claimed.reason };
  const job = claimed.job;

  const heart = startHeartbeat(ctx, job.id, options.heartbeatIntervalMs ?? JOB_HEARTBEAT_INTERVAL_MS);
  try {
    let end: JobEnd;
    try {
      end = await carryOut(ctx, job, heart.beat);
    } catch {
      // Anything unforeseen: a closed code, no cause. (The shared bodies already return the report to where it was.)
      logRun("generation_run_failed", "internal");
      end = failed("internal");
    }
    return await conclude(ctx, job, end);
  } finally {
    heart.stop();
  }
}

/** Writes the end of the job. Never throws. */
async function conclude(ctx: TenantContext, job: ClaimedJob, end: JobEnd): Promise<RunOutcome> {
  let code: JobFailureCode;
  if (end.kind === "succeeded") {
    try {
      const done = await finishJob(ctx, job.id, end.result);
      // The job was closed under us (its lease ran out and a later request reclaimed it): nothing more to say.
      if (!done.ok) return { ran: true, status: "failed", failureCode: "interrupted" };
      return { ran: true, status: "succeeded", resultCode: end.result.resultCode };
    } catch {
      // A result outside the closed shape is a bug (never an echo of it), or the database is unreachable: end the job as failed.
      logRun("generation_run_failed", "result_not_stored");
      code = "internal";
    }
  } else {
    code = end.code;
  }
  try {
    await failJob(ctx, job.id, code);
    return { ran: true, status: "failed", failureCode: code };
  } catch {
    logRun("generation_job_not_ended", code);
    return { ran: true, status: "left_running" };
  }
}

/** Steps 2 to 5. Returns how the job ends; throws only on a bug (the caller turns that into `internal`). */
async function carryOut(ctx: TenantContext, job: ClaimedJob, beat: () => void): Promise<JobEnd> {
  const session = await resolveRunSession(ctx, job.requestedByUserId);
  if (!session) return await endedBeforeRun(ctx, job, null, "access_ended");

  const config = await verifyJobConfig(ctx, job.configKey);
  if (!config.ok) return await endedBeforeRun(ctx, job, session, config.reason);
  beat();

  const checked = await revalidateJobRequest(session, job);
  if (!checked.ok) {
    if (checked.kind === "edited_text") return { kind: "succeeded", result: { resultCode: "needs_confirmation_edited" } };
    return await endedBeforeRun(ctx, job, session, checked.code);
  }

  const ids = { reportId: job.reportId, sectionId: job.sectionId };
  return job.mode === "stub" ? await runStub(ctx, job, session, checked.request, ids) : await runReal(ctx, job, session, checked.request, ids, beat);
}

/** A failure before the report was claimed: there is nothing to undo, only the closing audit row. */
async function endedBeforeRun(ctx: TenantContext, job: ClaimedJob, session: SessionContext | null, code: JobFailureCode): Promise<JobEnd> {
  await audit(
    { organizationId: ctx.organizationId, actorUserId: job.requestedByUserId, requestId: null },
    {
      action: "report.generation_failed",
      resourceType: "report",
      resourceId: job.reportId,
      outcome: "failure",
      metadata: { reason: code, mode: job.mode, job_id: job.id, ...(session ? { role: session.role } : {}) },
    },
  );
  return failed(code);
}

async function runStub(ctx: TenantContext, job: ClaimedJob, session: SessionContext, request: CheckedJobRequest, ids: { reportId: string; sectionId: string }): Promise<JobEnd> {
  const claim = await claimAtProceed(session, { ...ids, baseVersion: job.baseVersion, replaceEdited: job.replaceEdited });
  if (!claim.ok) return await endedBeforeRun(ctx, job, session, claim.reason === "not_found" ? "access_ended" : claim.reason === "busy" ? "internal" : "stale");
  const done = await completeStubGeneration(session, { ...ids, baseVersion: job.baseVersion }, { baseUrl: request.baseUrl, models: request.models, fromStatus: claim.fromStatus }, { jobId: job.id });
  if (done.ok) return { kind: "succeeded", result: { resultCode: "generated", versionId: done.versionId } };
  return failed(done.kind === "conflict" ? "stale" : done.reason); // the failure row and the report's return are already written
}

async function runReal(
  ctx: TenantContext,
  job: ClaimedJob,
  session: SessionContext,
  request: CheckedJobRequest,
  ids: { reportId: string; sectionId: string },
  beat: () => void,
): Promise<JobEnd> {
  if (!request.template) return await endedBeforeRun(ctx, job, session, "invalid_config"); // unreachable in real mode
  // The stored notes, read here and held in memory for this run only. Never logged, audited, copied into the job or returned.
  let stored;
  try {
    stored = await readReportNotes(session, ids.reportId);
  } catch {
    return await endedBeforeRun(ctx, job, session, "internal"); // ReportNotesStoreError: a code, no text
  }
  if (!stored.ok) return await endedBeforeRun(ctx, job, session, "access_ended");
  if (!stored.notes) return await endedBeforeRun(ctx, job, session, "stale"); // deleted since the request was made

  const outcome = await runPipelineBody({
    session,
    ids,
    pre: { ok: true, ...request, template: request.template },
    input: { confirm: job.confirm, baseVersion: job.baseVersion, replaceEdited: job.replaceEdited, notes: stored.notes.content, storedExtraction: stored.notes.extraction, notesAreStored: true },
    jobId: job.id,
    onProgress: beat,
  });
  return await endOfBody(ctx, job, session, outcome);
}

const closed = <T extends string>(allowed: readonly T[], values: readonly string[]): T[] => allowed.filter((a) => values.includes(a));

/** The body's outcome as the job's end. A failure that has no row yet (a refused claim) gets its closing audit row here. */
async function endOfBody(ctx: TenantContext, job: ClaimedJob, session: SessionContext, outcome: PipelineRunOutcome): Promise<JobEnd> {
  if (outcome.ok) {
    if (outcome.outcome === "generated") {
      const flags: JobFlag[] = closed(JOB_FLAGS, outcome.flags);
      return { kind: "succeeded", result: { resultCode: "generated", versionId: outcome.versionId, ...(flags.length > 0 ? { flags } : {}) } };
    }
    if (outcome.reason === "edited_text") return { kind: "succeeded", result: { resultCode: "needs_confirmation_edited" } };
    const missing: JobMissingField[] = closed(JOB_MISSING_FIELDS, outcome.missing);
    return { kind: "succeeded", result: { resultCode: "needs_confirmation_thin", missing, sensitive: outcome.sensitive } };
  }
  const code: JobFailureCode =
    outcome.kind === "failed"
      ? outcome.reason
      : outcome.kind === "not_found"
        ? "access_ended"
        : outcome.kind === "conflict"
          ? "stale"
          : outcome.kind === "not_configured"
            ? "invalid_config"
            : "internal"; // the practice was at its concurrency cap at the claim: nothing to wait on at job level, try again
  return outcome.recorded ? failed(code) : await endedBeforeRun(ctx, job, session, code);
}

/** The lease clock: refreshed on demand and on a timer, never overlapping itself. Errors are swallowed: a missed beat is not a failed run. */
function startHeartbeat(ctx: TenantContext, jobId: string, intervalMs: number) {
  let inFlight = false;
  const beat = () => {
    if (inFlight) return;
    inFlight = true;
    heartbeatJob(ctx, jobId)
      .catch(() => false)
      .finally(() => {
        inFlight = false;
      });
  };
  const timer = setInterval(beat, intervalMs);
  timer.unref?.();
  return { beat, stop: () => clearInterval(timer) };
}

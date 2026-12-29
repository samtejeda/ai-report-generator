import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import type { SessionContext } from "@/lib/auth/session";
import { REPORT_WRITE_ROLES } from "@/lib/auth/permissions";
import { buildAuditRow } from "@/lib/audit";
import { inferenceBaseUrl } from "@/lib/inference-endpoint";
import { BUSY_RETRY_SECONDS, GENERATION_LEASE_SECONDS, MAX_CONCURRENT_GENERATIONS } from "@/lib/reports/generation-limits";
import { parseModelConfig, type ParsedModels } from "@/lib/reports/generation";
import { configKeyMatches, generationConfigKey } from "@/lib/reports/job-config-key";
import { pgCode, UNIQUE_VIOLATION } from "./pg-error";
import { reportVisibilityFilter } from "./report-access";
import { checkGenerationRequest } from "./report-generate-pipeline";
import { startRateLimit, type FromStatus, type GenerateTarget, type Tx } from "./report-generate";
import {
  auditLog,
  JOB_FAILURE_CODES,
  JOB_FLAGS,
  JOB_MISSING_FIELDS,
  JOB_MODES,
  JOB_TYPE_GENERATE_SECTION,
  jobs,
  reportNotes,
  reports,
  reportVersions,
} from "./schema";
import { tenantDb, type TenantContext } from "./tenant";

/**
 * The data layer of async section generation (docs/ASYNC-GENERATION.md, slice 3 of 7). Nothing calls it yet
 * except its tests: the runner (slice 4) and the routes (slice 5) come later.
 *
 * A `jobs` row of type `generate_section` is the REQUEST record. `reports.status` stays the lock (the status
 * machine, `lib/reports/status.ts` and the migration 0013/0017 trigger are untouched). A job holds ids, counts,
 * times and codes from closed lists and nothing else: never notes, text, a prompt, an endpoint, a model word or a
 * free-text error (the database refuses a non-empty payload and any last_error for these rows, migration 0021).
 *
 *   enqueue    one transaction under the practice's generation lock: the same checks the sync precheck makes
 *              (the shared `checkGenerationRequest`), the limits, then the `report.generation_started` audit row
 *              and the job together. No audit row, no job. The report row is not touched (apart from reclaiming
 *              an abandoned run, as the sync path does).
 *   claimJob   queued -> running, stamps the lease clock, counts the attempt.
 *   heartbeat  refreshes the lease clock of a running job.
 *   finishJob  running -> succeeded with a closed result.
 *   failJob    queued | running -> failed with a code from the closed list.
 *   verifyJobConfig  the runner's check that the practice's endpoint and model_config are still what they were at enqueue.
 *   readLatestGenerationJob  a pure read for the status endpoint.
 *
 * Lease. A job is abandoned when it is `running` and its clock (`heartbeat_at`, else `locked_at`) is older than the
 * report lease (`GENERATION_LEASE_SECONDS`, the same 360 s), or `queued` for longer than that (its runner never
 * started: the partial unique index would otherwise keep the report blocked forever). An abandoned job is closed as
 * `failed` / `interrupted` by a WRITE at the next enqueue or claim, never by a read; the report is returned to its
 * prior status by the existing `reclaimIfStale`. A read shows an abandoned job as failed/interrupted without writing.
 *
 * Who may call: enqueue is for a person who may write a report (owner, associate); the others carry no person (the
 * runner builds its context from `requested_by_user_id`) and are tenant-scoped by `organizationId` alone. Every
 * statement goes through `tenantDb`, so the practice filter and row-level security apply to all of it.
 */

type Db = Parameters<typeof tenantDb>[1];
type JobRow = typeof jobs.$inferSelect;

export type JobMode = (typeof JOB_MODES)[number];
export type JobFailureCode = (typeof JOB_FAILURE_CODES)[number];
export type JobMissingField = (typeof JOB_MISSING_FIELDS)[number];
export type JobFlag = (typeof JOB_FLAGS)[number];

const uuid = z.uuid();
const GEN = eq(jobs.type, JOB_TYPE_GENERATE_SECTION);
const lease = sql`make_interval(secs => ${GENERATION_LEASE_SECONDS})`;
const ACTIVE = ["queued", "running"] as const;
/** The database's clock, so the lease is compared on one clock (the app server's clock may differ). Drizzle sends the SQL fragment as the value. */
const dbNow = sql`now()` as unknown as Date;

/** Abandoned: a running job whose clock is older than the lease, or a queued one older than the lease. Uses the database clock. */
const jobIsStale = sql`((${jobs.status} = 'running' and coalesce(${jobs.heartbeatAt}, ${jobs.lockedAt}, ${jobs.createdAt}) < now() - ${lease}) or (${jobs.status} = 'queued' and ${jobs.createdAt} < now() - ${lease}))`;
const jobIsLive = sql`((${jobs.status} = 'running' and coalesce(${jobs.heartbeatAt}, ${jobs.lockedAt}, ${jobs.createdAt}) >= now() - ${lease}) or (${jobs.status} = 'queued' and ${jobs.createdAt} >= now() - ${lease}))`;

function assertWriter(session: SessionContext) {
  if (!(REPORT_WRITE_ROLES as readonly string[]).includes(session.role)) throw new Error("generating a section is not allowed for this role");
}

/** True when an enqueue lost to another active job for the same report (the partial unique index). Pure; tested without a database. */
export function isActiveJobConflict(error: unknown): boolean {
  return pgCode(error) === UNIQUE_VIOLATION;
}

/** Closes the report's active job as failed/interrupted if it is abandoned. Returns what is left: nothing active, or a live job. */
async function closeAbandonedJob(t: Tx, reportId: string): Promise<{ live: boolean }> {
  const [active] = await t.find(jobs, { where: and(GEN, eq(jobs.resourceId, reportId), inArray(jobs.status, ACTIVE)), limit: 1 });
  if (!active) return { live: false };
  const closed = await t.update(jobs, active.id, { status: "failed", resultCode: "failed", failureCode: "interrupted" }, and(inArray(jobs.status, ACTIVE), jobIsStale));
  return { live: !closed[0] };
}

/** Live generations of the practice: reports that say `generating` within the lease, plus reports with a live job, each counted once. True at the cap. */
async function atConcurrencyCapWithJobs(t: Tx): Promise<boolean> {
  const generating = await t.find(reports, { where: and(eq(reports.status, "generating"), sql`${reports.updatedAt} >= now() - ${lease}`), columns: ["id"], limit: MAX_CONCURRENT_GENERATIONS });
  const queuedOrRunning = await t.find(jobs, { where: and(GEN, inArray(jobs.status, ACTIVE), jobIsLive), columns: ["resourceId"], limit: MAX_CONCURRENT_GENERATIONS });
  const ids = new Set<string>(generating.map((r) => r.id));
  for (const j of queuedOrRunning) if (j.resourceId) ids.add(j.resourceId);
  return ids.size >= MAX_CONCURRENT_GENERATIONS;
}

// ---------------------------------------------------------------------------------------------------------
// enqueue

export type EnqueueInput = GenerateTarget & { confirm: boolean; mode: JobMode };

export type EnqueueResult =
  | { ok: true; jobId: string; fromStatus: FromStatus }
  /** `not_generatable` covers a finalized or busy report, a section that moved on, and a second active job for the report (the 409 conflict). */
  | { ok: false; reason: "not_found" | "not_configured" | "not_generatable" }
  /** The current text is a person's own edit and `replaceEdited` was not sent: no job, nothing counted (the sync path's answer). */
  | { ok: false; reason: "edited_text" }
  /** Real mode only: there are no stored notes for the report. */
  | { ok: false; reason: "notes_missing" }
  | { ok: false; reason: "rate_limited" | "busy"; retryAfterSeconds: number };

export async function enqueueGeneration(session: SessionContext, input: EnqueueInput, db?: Db): Promise<EnqueueResult> {
  assertWriter(session);
  if (!(JOB_MODES as readonly string[]).includes(input.mode)) throw new Error("unknown generation mode");
  const visible = reportVisibilityFilter(session);
  if (visible === null || !uuid.safeParse(input.reportId).success || !uuid.safeParse(input.sectionId).success) return { ok: false, reason: "not_found" };
  try {
    return await tenantDb({ organizationId: session.organizationId }, db).transaction(async (t): Promise<EnqueueResult> => {
      // One enqueue (or claim) at a time per practice, so the checks and the insert below cannot be raced.
      await t.lock("generation");

      const checked = await checkGenerationRequest(
        t,
        session,
        visible,
        {
          reportId: input.reportId,
          sectionId: input.sectionId,
          baseVersion: input.baseVersion,
          replaceEdited: input.replaceEdited,
          mode: input.mode,
          // Async takes stored notes only. Existence only: the text is never read here.
          notesAvailable: async (tx, reportId) => (await tx.find(reportNotes, { where: eq(reportNotes.reportId, reportId), columns: ["id"], limit: 1 })).length > 0,
        },
        {
          // An abandoned job is closed (and the report's own lease handled right after, by the shared check); a live one means a duplicate submit.
          beforeStateChecks: async (tx, report) => ((await closeAbandonedJob(tx, report.id)).live ? { ok: false, reason: "not_generatable" } : undefined),
        },
      );
      if (!checked.ok) return checked;

      const limited = await startRateLimit(t, session);
      if (limited) return { ok: false, reason: "rate_limited", retryAfterSeconds: limited.retryAfterSeconds };
      if (await atConcurrencyCapWithJobs(t)) return { ok: false, reason: "busy", retryAfterSeconds: BUSY_RETRY_SECONDS };

      // The started row and the job are one unit. A failed audit write throws out of the transaction, so there is
      // no job; a lost race on the unique index throws too, so the row is not left behind and no quota is spent.
      await t.insert(auditLog, {
        ...buildAuditRow({
          action: "report.generation_started",
          resourceType: "report_generation",
          resourceId: checked.report.id,
          metadata: { role: session.role, mode: input.mode, from_status: checked.status },
        }),
        actorUserId: session.userId,
        requestId: null,
      });
      const [job] = await t.insert(jobs, {
        type: JOB_TYPE_GENERATE_SECTION,
        resourceType: "report",
        resourceId: checked.report.id,
        sectionId: checked.section.id,
        baseVersion: input.baseVersion,
        replaceEdited: input.replaceEdited,
        confirm: input.confirm,
        requestedByUserId: session.userId,
        mode: input.mode,
        configKey: generationConfigKey(checked.organization.inferenceEndpoint, checked.organization.modelConfig),
      });
      return { ok: true, jobId: job.id, fromStatus: checked.status };
    });
  } catch (error) {
    // Two requests for one report that both got past the checks (the practice lock makes this rare): the index decides.
    if (isActiveJobConflict(error)) return { ok: false, reason: "not_generatable" };
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------------------
// claim, heartbeat, finish, fail

/** What the runner needs to carry out a request. Ids, flags and a code; nothing from a client's record. */
export type ClaimedJob = {
  id: string;
  reportId: string;
  sectionId: string;
  baseVersion: number;
  replaceEdited: boolean;
  confirm: boolean;
  requestedByUserId: string;
  mode: JobMode;
  configKey: string;
  attempts: number;
};

export type ClaimJobResult =
  | { ok: true; job: ClaimedJob }
  | { ok: false; reason: "not_found" | "not_queued" }
  /** The job waited longer than the lease for a runner: it was closed as failed/interrupted instead of started. */
  | { ok: false; reason: "expired" };

function toClaimed(row: JobRow): ClaimedJob | null {
  if (!row.resourceId || !row.sectionId || row.baseVersion === null || row.replaceEdited === null || row.confirm === null || !row.requestedByUserId || !row.mode || !row.configKey) return null;
  return {
    id: row.id,
    reportId: row.resourceId,
    sectionId: row.sectionId,
    baseVersion: row.baseVersion,
    replaceEdited: row.replaceEdited,
    confirm: row.confirm,
    requestedByUserId: row.requestedByUserId,
    mode: row.mode,
    configKey: row.configKey,
    attempts: row.attempts,
  };
}

/** queued -> running, in one guarded statement: of two runners that race for a job exactly one wins. */
export async function claimJob(ctx: TenantContext, jobId: string, db?: Db): Promise<ClaimJobResult> {
  if (!uuid.safeParse(jobId).success) return { ok: false, reason: "not_found" };
  return tenantDb(ctx, db).transaction(async (t): Promise<ClaimJobResult> => {
    const claimed = await t.update(
      jobs,
      jobId,
      { status: "running", lockedAt: dbNow, heartbeatAt: dbNow, attempts: sql`${jobs.attempts} + 1` as unknown as number },
      and(GEN, eq(jobs.status, "queued"), sql`not ${jobIsStale}`),
    );
    if (claimed[0]) {
      const job = toClaimed(claimed[0]);
      if (job) return { ok: true, job };
      throw new Error("generation job is missing its request"); // the database CHECK makes this unreachable
    }
    const [existing] = await t.find(jobs, { where: and(GEN, eq(jobs.id, jobId)), limit: 1 });
    if (!existing) return { ok: false, reason: "not_found" };
    if (existing.status !== "queued") return { ok: false, reason: "not_queued" };
    // Queued and not claimable can only mean abandoned: close it, so the report is not blocked behind it.
    await t.update(jobs, jobId, { status: "failed", resultCode: "failed", failureCode: "interrupted" }, and(eq(jobs.status, "queued"), jobIsStale));
    return { ok: false, reason: "expired" };
  });
}

/** Refreshes the lease clock of a running job. False when the job is no longer running (finished, failed or reclaimed): the runner should stop. */
export async function heartbeatJob(ctx: TenantContext, jobId: string, db?: Db): Promise<boolean> {
  if (!uuid.safeParse(jobId).success) return false;
  const rows = await tenantDb(ctx, db).update(jobs, jobId, { heartbeatAt: dbNow }, and(GEN, eq(jobs.status, "running")));
  return rows.length > 0;
}

/** The closed result of a finished job. Mirrors the CHECK jobs_generate_result_shape: a version only for `generated`. */
const flagList = z.array(z.enum(JOB_FLAGS)).max(JOB_FLAGS.length).refine((a) => new Set(a).size === a.length);
const missingList = z.array(z.enum(JOB_MISSING_FIELDS)).max(JOB_MISSING_FIELDS.length).refine((a) => new Set(a).size === a.length);
const jobResultSchema = z.discriminatedUnion("resultCode", [
  z.strictObject({ resultCode: z.literal("generated"), versionId: z.uuid(), flags: flagList.optional() }),
  z.strictObject({ resultCode: z.literal("needs_confirmation_thin"), missing: missingList, sensitive: z.boolean(), flags: flagList.optional() }),
  z.strictObject({ resultCode: z.literal("needs_confirmation_edited") }),
]);
export type JobResult = z.input<typeof jobResultSchema>;

export type FinishJobResult = { ok: true } | { ok: false; reason: "not_running" };

/** running -> succeeded. A result outside the closed shape is a bug in the caller and throws with a fixed message (never an echo of the input). */
export async function finishJob(ctx: TenantContext, jobId: string, result: JobResult, db?: Db): Promise<FinishJobResult> {
  const parsed = jobResultSchema.safeParse(result);
  if (!parsed.success) throw new Error("invalid generation job result");
  if (!uuid.safeParse(jobId).success) return { ok: false, reason: "not_running" };
  const r = parsed.data;
  const rows = await tenantDb(ctx, db).update(
    jobs,
    jobId,
    {
      status: "succeeded",
      resultCode: r.resultCode,
      resultVersionId: r.resultCode === "generated" ? r.versionId : null,
      missing: r.resultCode === "needs_confirmation_thin" ? r.missing : null,
      sensitive: r.resultCode === "needs_confirmation_thin" ? r.sensitive : null,
      flags: r.resultCode === "needs_confirmation_edited" ? null : (r.flags ?? null),
    },
    and(GEN, eq(jobs.status, "running")),
  );
  return rows.length > 0 ? { ok: true } : { ok: false, reason: "not_running" };
}

export type FailJobResult = { ok: true } | { ok: false; reason: "not_active" };

/** queued | running -> failed with a code from the closed list. Terminal rows are never moved (the guard, and the database trigger behind it). */
export async function failJob(ctx: TenantContext, jobId: string, failureCode: JobFailureCode, db?: Db): Promise<FailJobResult> {
  if (!(JOB_FAILURE_CODES as readonly string[]).includes(failureCode)) throw new Error("unknown generation job failure code");
  if (!uuid.safeParse(jobId).success) return { ok: false, reason: "not_active" };
  const rows = await tenantDb(ctx, db).update(jobs, jobId, { status: "failed", resultCode: "failed", failureCode }, and(GEN, inArray(jobs.status, ACTIVE)));
  return rows.length > 0 ? { ok: true } : { ok: false, reason: "not_active" };
}

// ---------------------------------------------------------------------------------------------------------
// config check

export type JobConfigCheck =
  | { ok: true; baseUrl: string; models: ParsedModels }
  | { ok: false; reason: "config_changed" | "invalid_config" };

/**
 * The runner's check before any model call: the practice's endpoint and model_config, read from its organization
 * row now, must hash to the `config_key` stored at enqueue. A difference is `config_changed` (a deliberate owner
 * change between the request and the run); the run ends with no model call and no fallback. On a match the
 * address and models to use come from THIS read, never from the job. `invalid_config` covers a stored value that
 * no longer passes the allow-list or the model_config schema.
 */
export async function verifyJobConfig(ctx: TenantContext, configKey: string, db?: Db): Promise<JobConfigCheck> {
  const org = await tenantDb(ctx, db).organization();
  if (!configKeyMatches(configKey, org?.inferenceEndpoint, org?.modelConfig)) return { ok: false, reason: "config_changed" };
  const base = inferenceBaseUrl(org?.inferenceEndpoint);
  const models = parseModelConfig(org?.modelConfig);
  if (!base.ok || !models.ok) return { ok: false, reason: "invalid_config" };
  return { ok: true, baseUrl: base.baseUrl, models: models.models };
}

// ---------------------------------------------------------------------------------------------------------
// the status read

/** What the status endpoint may show about a job. No ids but the section's, no person, no endpoint, no text. */
export type GenerationJobView = {
  status: JobRow["status"];
  resultCode: JobRow["resultCode"];
  failureCode: JobRow["failureCode"];
  sectionId: string;
  /** The number of the version a `generated` run stored; null otherwise. */
  version: number | null;
  missing: JobMissingField[];
  sensitive: boolean | null;
  flags: JobFlag[];
  /** When the job was queued. */
  startedAt: string;
};

export type LatestJobResult = { ok: true; job: GenerationJobView | null } | { ok: false; reason: "not_found" };

/**
 * The report's latest generation job, or null if it never had one. A PURE READ: one transaction of selects, no
 * write, no audit row, no counter. Same visibility rule as the report (a report the caller may not see is the
 * same `not_found` as one that does not exist). An abandoned job is SHOWN as failed/interrupted; the row itself is
 * closed by the next enqueue or claim, never here.
 */
export async function readLatestGenerationJob(session: SessionContext, reportId: string, db?: Db): Promise<LatestJobResult> {
  const visible = reportVisibilityFilter(session);
  if (visible === null || !uuid.safeParse(reportId).success) return { ok: false, reason: "not_found" };
  return tenantDb({ organizationId: session.organizationId }, db).transaction(async (t): Promise<LatestJobResult> => {
    const [report] = await t.find(reports, { where: and(eq(reports.id, reportId), visible), limit: 1 });
    if (!report) return { ok: false, reason: "not_found" };
    const [job] = await t.find(jobs, { where: and(GEN, eq(jobs.resourceId, report.id)), orderBy: [desc(jobs.createdAt), desc(jobs.id)], limit: 1 });
    if (!job || !job.sectionId) return { ok: true, job: null };

    const abandoned = ACTIVE.includes(job.status as (typeof ACTIVE)[number]) && (await t.find(jobs, { where: and(eq(jobs.id, job.id), jobIsStale), columns: ["id"], limit: 1 })).length > 0;
    let version: number | null = null;
    if (job.resultVersionId) {
      const [v] = await t.find(reportVersions, { where: and(eq(reportVersions.id, job.resultVersionId), eq(reportVersions.reportId, report.id)), columns: ["versionNumber"], limit: 1 });
      version = v?.versionNumber ?? null;
    }
    return {
      ok: true,
      job: {
        status: abandoned ? "failed" : job.status,
        resultCode: abandoned ? "failed" : job.resultCode,
        failureCode: abandoned ? "interrupted" : job.failureCode,
        sectionId: job.sectionId,
        version,
        missing: job.missing ?? [],
        sensitive: job.sensitive,
        flags: job.flags ?? [],
        startedAt: job.createdAt.toISOString(),
      },
    };
  });
}

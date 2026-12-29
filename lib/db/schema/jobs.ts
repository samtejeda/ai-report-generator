import { sql } from "drizzle-orm";
import { boolean, char, check, foreignKey, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createdAt, organizationId, pk, updatedAt } from "./_shared";
import { users } from "./users";

export const JOB_STATUSES = ["queued", "running", "succeeded", "failed"] as const;

/** The one job type that exists today (async report generation, docs/ASYNC-GENERATION.md). */
export const JOB_TYPE_GENERATE_SECTION = "generate_section";

// ---- Closed lists for the generate_section columns (migration 0021). Each is a CHECK in the database
// and a test keeps the SQL and these arrays equal. None of them can hold free text.
export const JOB_MODES = ["stub", "real"] as const;
export const JOB_RESULT_CODES = ["generated", "needs_confirmation_thin", "needs_confirmation_edited", "failed"] as const;
/**
 * Why a generation job failed: the GenerationFailure list (lib/reports/generation.ts, which is
 * AUDIT_GENERATION_FAILURES in lib/audit.ts) plus three codes only a job can have. This file may not import
 * lib/audit (it imports the schema); lib/db/jobs-schema.test.ts keeps the three lists equal.
 */
export const JOB_FAILURE_CODES = [
  "unreachable",
  "timeout",
  "bad_response",
  "invalid_output",
  "invalid_config",
  "not_implemented",
  "stale",
  "internal",
  "config_changed",
  "access_ended",
  "interrupted",
] as const;
/** The field categories the filter pass can say the notes lack (AUDIT_MISSING_FIELDS in lib/audit.ts). */
export const JOB_MISSING_FIELDS = ["observations", "test_scores", "quotes", "family_context"] as const;
/** The section flags a generation can carry (AUDIT_SECTION_FLAGS in lib/audit.ts). */
export const JOB_FLAGS = ["insufficient_input", "sensitive_content_detected", "low_confidence_interpretation"] as const;

const sqlList = (list: readonly string[]) => sql.raw(list.map((v) => `'${v}'`).join(", "));
const GEN = sql.raw(`'${JOB_TYPE_GENERATE_SECTION}'`);

// Async work. Today only `generate_section` rows exist (docs/ASYNC-GENERATION.md); the generic columns
// (type, payload, attempts, run_at, locked_at) keep their original meaning for other job types.
// Everything a job holds is an id, a time, a number or a code from a closed list: never client content, a
// prompt, model output, an endpoint or free text. For a generate_section row the database itself refuses a
// non-empty payload and any last_error (CHECKs below), so text cannot get in even by a bug.
// resource_type/resource_id (and section_id, result_version_id) carry no FK on purpose: a job can point at
// any resource type, and purge_client() deletes the jobs of a purged client's reports by resource id.
// app_runtime can select and insert, update only the progress and result columns, and never delete
// (migration 0021); only purge_client() (SECURITY DEFINER) deletes jobs.
export const jobs = pgTable(
  "jobs",
  {
    id: pk(),
    organizationId: organizationId(),
    type: text("type").notNull(),
    status: text("status", { enum: JOB_STATUSES }).notNull().default("queued"),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull().default({}),
    resourceType: text("resource_type"),
    resourceId: uuid("resource_id"),
    attempts: integer("attempts").notNull().default(0),
    runAt: timestamp("run_at", { withTimezone: true }).notNull().defaultNow(),
    lockedAt: timestamp("locked_at", { withTimezone: true }),
    // Always null for a generate_section row. Never a stack with request data.
    lastError: text("last_error"),
    // ---- The request (generate_section; null on other types). Immutable once the row exists.
    sectionId: uuid("section_id"),
    // The section version the person saw (0 for an empty section).
    baseVersion: integer("base_version"),
    replaceEdited: boolean("replace_edited"),
    confirm: boolean("confirm"),
    requestedByUserId: uuid("requested_by_user_id"),
    mode: text("mode", { enum: JOB_MODES }),
    // SHA-256 hex of the endpoint + model_config at enqueue; the runner refuses to run if it changed.
    configKey: char("config_key", { length: 64 }),
    // ---- Progress and result (the only columns app_runtime may update, besides status and attempts).
    // The job's lease clock: set when it starts running and refreshed while it does.
    heartbeatAt: timestamp("heartbeat_at", { withTimezone: true }),
    resultCode: text("result_code", { enum: JOB_RESULT_CODES }),
    failureCode: text("failure_code", { enum: JOB_FAILURE_CODES }),
    resultVersionId: uuid("result_version_id"),
    missing: text("missing", { enum: JOB_MISSING_FIELDS }).array(),
    sensitive: boolean("sensitive"),
    flags: text("flags", { enum: JOB_FLAGS }).array(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("jobs_queue_idx")
      .on(t.status, t.runAt)
      .where(sql`${t.status} = 'queued'`),
    index("jobs_org_status_idx").on(t.organizationId, t.status),
    index("jobs_org_resource_idx").on(t.organizationId, t.resourceType, t.resourceId),
    // Covers the composite FK below (a person cannot be removed while a job names them).
    index("jobs_org_requested_by_idx").on(t.organizationId, t.requestedByUserId),
    // One active generation per report: also the duplicate-submit guard. A new job is allowed once the
    // earlier one is succeeded or failed.
    uniqueIndex("jobs_one_active_generation_uq")
      .on(t.organizationId, t.resourceId)
      .where(sql`${t.type} = ${GEN} and ${t.status} in ('queued', 'running')`),
    foreignKey({
      name: "jobs_requested_by_fk",
      columns: [t.organizationId, t.requestedByUserId],
      foreignColumns: [users.organizationId, users.id],
    }).onDelete("restrict"),
    check("jobs_status_valid", sql`${t.status} in ('queued','running','succeeded','failed')`),
    check("jobs_attempts_nonneg", sql`${t.attempts} >= 0`),
    check("jobs_mode_valid", sql`${t.mode} is null or ${t.mode} in (${sqlList(JOB_MODES)})`),
    check("jobs_result_code_valid", sql`${t.resultCode} is null or ${t.resultCode} in (${sqlList(JOB_RESULT_CODES)})`),
    check("jobs_failure_code_valid", sql`${t.failureCode} is null or ${t.failureCode} in (${sqlList(JOB_FAILURE_CODES)})`),
    check("jobs_base_version_range", sql`${t.baseVersion} is null or (${t.baseVersion} >= 0 and ${t.baseVersion} <= 1000000)`),
    check("jobs_config_key_shape", sql`${t.configKey} is null or ${t.configKey} ~ '^[0-9a-f]{64}$'`),
    // `<@` is false for an array holding a NULL element, so this also refuses NULLs inside the list.
    check(
      "jobs_missing_valid",
      sql`${t.missing} is null or (cardinality(${t.missing}) <= ${sql.raw(String(JOB_MISSING_FIELDS.length))} and ${t.missing} <@ array[${sqlList(JOB_MISSING_FIELDS)}]::text[])`,
    ),
    check(
      "jobs_flags_valid",
      sql`${t.flags} is null or (cardinality(${t.flags}) <= ${sql.raw(String(JOB_FLAGS.length))} and ${t.flags} <@ array[${sqlList(JOB_FLAGS)}]::text[])`,
    ),
    // generate_section rows: no free text can enter.
    check("jobs_generate_no_free_text", sql`${t.type} <> ${GEN} or (${t.payload} = '{}'::jsonb and ${t.lastError} is null)`),
    // generate_section rows: the request is complete.
    check(
      "jobs_generate_request_present",
      sql`${t.type} <> ${GEN} or (${t.resourceType} = 'report' and ${t.resourceId} is not null and ${t.sectionId} is not null and ${t.baseVersion} is not null and ${t.replaceEdited} is not null and ${t.confirm} is not null and ${t.requestedByUserId} is not null and ${t.mode} is not null and ${t.configKey} is not null)`,
    ),
    // generate_section rows: the result matches the status. Waiting or running: no result at all (a running
    // job has its lease clock). Succeeded: one of the three answers, no failure code, a version only for
    // `generated`. Failed: result_code `failed`, a failure code, no version.
    check(
      "jobs_generate_result_shape",
      sql`${t.type} <> ${GEN} or (
        (${t.status} in ('queued', 'running') and ${t.resultCode} is null and ${t.failureCode} is null and ${t.resultVersionId} is null and ${t.missing} is null and ${t.sensitive} is null and ${t.flags} is null and (${t.status} <> 'running' or ${t.heartbeatAt} is not null))
        or (${t.status} = 'succeeded' and ${t.resultCode} in ('generated', 'needs_confirmation_thin', 'needs_confirmation_edited') and ${t.failureCode} is null and ((${t.resultCode} = 'generated') = (${t.resultVersionId} is not null)))
        or (${t.status} = 'failed' and ${t.resultCode} = 'failed' and ${t.failureCode} is not null and ${t.resultVersionId} is null and ${t.missing} is null and ${t.sensitive} is null and ${t.flags} is null)
      )`,
    ),
  ],
);

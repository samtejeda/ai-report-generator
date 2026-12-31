import type { SessionContext } from "@/lib/auth/session";
import { GENERATION_POLLS_PER_MINUTE } from "@/lib/reports/generation-limits";
import { readLatestGenerationJob, type LatestJobResult } from "./generation-jobs";
import { tenantDb } from "./tenant";

/**
 * The data function behind GET /api/reports/{id}/generation (docs/ASYNC-GENERATION.md, section 4): the report's latest
 * generation job, behind a per-person limit.
 *
 * NO AUDIT ROW, ON PURPOSE (the same decision as the state check, PROGRESS.md decision 14, extended for this endpoint):
 * opening a report and every generation are already audited, a poll carries no client text, and a row per poll (one every
 * 2 to 5 seconds while a run goes on) would only bury real events. Do not add an `audit()` call here or in the route;
 * lib/reports/generate-async.test.ts fails if one appears. The abuse control is the limit below, not a log.
 *
 * The only write is the read-limit counter (`tenantDb.countRead`, key `generation_poll`). It is counted FIRST, in its own
 * transaction and per person (not per report), before anything about the report is looked up, so a 429 is the same for a
 * visible, a foreign and a missing report and says nothing about any of them. The job read after it is a pure read
 * (`readLatestGenerationJob`): an abandoned job is shown as failed/interrupted, never closed here.
 */

type Db = Parameters<typeof tenantDb>[1];

export type GenerationStatusResult = LatestJobResult | { ok: false; reason: "rate_limited"; retryAfterSeconds: number };

export async function getGenerationStatus(session: SessionContext, reportId: string, db?: Db): Promise<GenerationStatusResult> {
  const used = await tenantDb({ organizationId: session.organizationId }, db).transaction((t) => t.countRead(session.userId, "generation_poll", GENERATION_POLLS_PER_MINUTE));
  if (used.count > GENERATION_POLLS_PER_MINUTE) return { ok: false, reason: "rate_limited", retryAfterSeconds: used.secondsLeft };
  return readLatestGenerationJob(session, reportId, db);
}

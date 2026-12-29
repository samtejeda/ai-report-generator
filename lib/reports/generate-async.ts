import { after } from "next/server";
import { z } from "zod";
import { jsonError, jsonOk } from "@/lib/api/respond";
import type { SessionContext } from "@/lib/auth/session";
import { enqueueGeneration, failJob } from "@/lib/db/generation-jobs";
import { getEnv } from "@/lib/env";
import { baseVersionSchema } from "@/lib/reports/content";
import { runGenerationJob } from "@/lib/reports/generation-runner";
import { GENERATION_POLL_AFTER_SECONDS } from "@/lib/reports/generation-limits";

/**
 * POST /api/reports/{id}/sections/{sectionId}/generate with GENERATION_ASYNC=on (docs/ASYNC-GENERATION.md, slice 5).
 * Called by the route after the guard (owner or associate, own origin, session) and the id check; with the flag off
 * the route never gets here and behaves exactly as before.
 *
 *   1. parse     a strict body of closed fields. `notes` is NOT accepted (stored notes only: a job carries no content
 *                and the runner cannot see this request): it is a 400 `validation_failed`, like any unknown key.
 *   2. enqueue   `enqueueGeneration` (the checks of the sync precheck, the limits, the `report.generation_started`
 *                audit row and the job in one transaction). Nothing was started if it refuses.
 *   3. answer    202 `{data:{status:"queued", pollAfterSeconds}}`: no job id, no endpoint, no config key, no text.
 *   4. run       `after()` runs `runGenerationJob` once the response is out. It is best effort by Next's own
 *                documentation (same process, no retry, lost when the server stops): the job row is the durable
 *                truth, and an abandoned job is closed by the lease (360 s) at the next enqueue or claim.
 */

const stubBody = z.strictObject({ baseVersion: baseVersionSchema.optional(), replaceEdited: z.boolean().optional() });
const realBody = stubBody.extend({ confirm: z.boolean().optional() });
// The body is two or three small fields; anything longer is refused before it is parsed.
const MAX_BODY_CHARS = 256;

export async function enqueueGenerationRoute(request: Request, session: SessionContext, ids: { reportId: string; sectionId: string }): Promise<Response> {
  const mode = getEnv().INFERENCE_MODE;
  const text = await request.text();
  let value: unknown = {};
  if (text.length > 0) {
    try {
      value = text.length <= MAX_BODY_CHARS ? JSON.parse(text) : null;
    } catch {
      value = null;
    }
  }
  const parsed = (mode === "real" ? realBody : stubBody).safeParse(value);
  if (!parsed.success) return jsonError("validation_failed");
  const body: z.infer<typeof realBody> = parsed.data;

  const result = await enqueueGeneration(session, {
    ...ids,
    baseVersion: body.baseVersion ?? 0,
    replaceEdited: body.replaceEdited === true,
    confirm: body.confirm === true,
    mode,
  });
  if (!result.ok) {
    switch (result.reason) {
      case "not_found":
        return jsonError("not_found");
      case "not_generatable":
        return jsonError("conflict");
      case "not_configured":
        return jsonError("inference_not_configured");
      case "notes_missing":
        return jsonError("validation_failed");
      case "rate_limited":
      case "busy":
        return jsonError("rate_limited", { retryAfterSeconds: result.retryAfterSeconds });
      case "edited_text":
        // The current text is a person's own edit: nothing was queued or counted; the answer is the sync route's.
        return jsonOk({ data: { outcome: "needs_confirmation", reason: "edited_text", reportStatus: "generated" } });
    }
  }

  const { jobId } = result;
  const organizationId = session.organizationId;
  try {
    after(async () => {
      try {
        await runGenerationJob(jobId, organizationId);
      } catch {
        // runGenerationJob does not throw; if it ever does, say so with a fixed event and nothing else (the lease closes the job).
        console.error(JSON.stringify({ event: "generation_run_failed", code: "after_threw" }));
      }
    });
  } catch {
    // The work could not be scheduled: end the job now instead of leaving it queued (and the report blocked) for the lease.
    await failJob({ organizationId }, jobId, "internal").catch(() => undefined);
    return jsonError("internal_error");
  }
  return jsonOk({ data: { status: "queued", pollAfterSeconds: GENERATION_POLL_AFTER_SECONDS } }, 202);
}

import { InferenceError, runInference } from "@/lib/ai/inference";
import { audit } from "@/lib/audit";
import type { SessionContext } from "@/lib/auth/session";
import { claimGeneration, failGeneration, finishGeneration, type FromStatus } from "@/lib/db/report-generate";
import { getEnv } from "@/lib/env";
import { generatedTextSchema } from "./content";
import { GENERATION_CALL_TIMEOUT_MS } from "./generation-limits";
import { stubLlmMetadataSchema, type GenerationFailure } from "./generation";

/**
 * One section generation, start to finish (the dev-stub loop). The route calls this and nothing
 * else; this is the only module that reaches inference, and only through lib/ai/inference.ts.
 *
 * What is sent to the model: nothing this code chooses. `runInference` in stub mode sends one
 * fixed neutral prompt (STUB_PROMPT) to the model tag and has no parameter for a prompt, so no
 * client data and no methodology text can leave the app from here. The endpoint is the practice's
 * own allow-listed address, read from its organization row by the claim step; if there is none
 * there is nothing to call and nothing changes.
 *
 * What comes back is untrusted: it is checked (not empty, length, characters) before it is stored,
 * and stored only as `{text}`.
 *
 * The report is never left `generating`: whatever goes wrong after the claim ends in `error` (one
 * guarded transaction that also writes the failure row). If even that cannot be written, the lease
 * in lib/reports/generation-limits.ts lets the next request reclaim the report.
 */

export type GenerateOutcome =
  | { ok: true; section: { id: string; version: number; editType: "ai_generated" | "ai_regenerated_section"; text: string } }
  /** The current text is a person's own edit and `replaceEdited` was not sent: no model call, nothing written. */
  | { ok: false; kind: "needs_confirmation"; reportStatus: "generated" }
  | { ok: false; kind: "not_found" | "conflict" | "not_configured" }
  | { ok: false; kind: "rate_limited"; retryAfterSeconds: number }
  | { ok: false; kind: "failed"; reason: GenerationFailure };

export async function generateSection(session: SessionContext, ids: { reportId: string; sectionId: string; baseVersion: number; replaceEdited: boolean }): Promise<GenerateOutcome> {
  // This PR is stub only. Any other mode is "not available", decided before the database is touched.
  if (getEnv().INFERENCE_MODE !== "stub") return { ok: false, kind: "not_configured" };

  const claim = await claimGeneration(session, ids);
  if (!claim.ok) {
    if (claim.reason === "edited_text") return { ok: false, kind: "needs_confirmation", reportStatus: claim.reportStatus };
    if (claim.reason === "rate_limited" || claim.reason === "busy") return { ok: false, kind: "rate_limited", retryAfterSeconds: claim.retryAfterSeconds };
    return { ok: false, kind: claim.reason === "not_generatable" ? "conflict" : claim.reason };
  }

  const done = await completeStubGeneration(session, ids, claim);
  if (done.ok) return { ok: true, section: done.section };
  return done;
}

/** What a finished stub run reports: the sync answer plus the version row it wrote (the async job records it). */
export type StubRunOutcome = { ok: true; section: { id: string; version: number; editType: "ai_generated" | "ai_regenerated_section"; text: string }; versionId: string } | { ok: false; kind: "conflict" } | { ok: false; kind: "failed"; reason: GenerationFailure };

/**
 * Everything after the claim: the one fixed call, the check of what came back, the store and the audit row. Shared
 * by the sync route (above) and the async runner (lib/reports/generation-runner.ts). The report must already be
 * claimed (`generating`, from `claimed.fromStatus`). It never throws: whatever goes wrong ends the report back
 * where it was claimed from and comes out as a code. `jobId` is the async job this run belongs to; it is written to
 * the audit rows and nowhere else.
 */
export async function completeStubGeneration(
  session: SessionContext,
  ids: { reportId: string; sectionId: string; baseVersion: number },
  claimed: { baseUrl: string; models: { stub?: string; filter?: string; worker?: string }; fromStatus: FromStatus },
  options: { jobId?: string } = {},
): Promise<StubRunOutcome> {
  const actor = { organizationId: session.organizationId, actorUserId: session.userId };
  const jobMeta: Record<string, string> = options.jobId ? { job_id: options.jobId } : {};
  let known: { model?: string; latencyMs?: number } = {};

  const fail = async (reason: GenerationFailure): Promise<StubRunOutcome> => {
    try {
      await failGeneration(session, { reportId: ids.reportId, reason, mode: "stub", ...known, ...(options.jobId ? { jobId: options.jobId } : {}) });
    } catch {
      // Nothing more can be done here; the lease frees the report. Code only, no payload.
      console.error(JSON.stringify({ event: "generation_fail_write_failed", reason }));
    }
    return { ok: false, kind: "failed", reason };
  };

  try {
    let result;
    try {
      result = await runInference({ mode: "stub", endpoint: claimed.baseUrl, models: claimed.models, timeoutMs: GENERATION_CALL_TIMEOUT_MS });
    } catch (error) {
      return await fail(error instanceof InferenceError ? error.code : "internal");
    }
    known = { model: result.model, latencyMs: result.latencyMs };

    const text = generatedTextSchema.safeParse(result.text);
    if (!text.success) return await fail("invalid_output");
    const metadata = stubLlmMetadataSchema.safeParse({
      mode: "stub",
      model: result.model,
      inputTokens: result.usage.inputTokens ?? null,
      outputTokens: result.usage.outputTokens ?? null,
      latencyMs: result.latencyMs,
      costUsd: 0,
    });
    if (!metadata.success) return await fail("invalid_output");

    const finished = await finishGeneration(session, { reportId: ids.reportId, sectionId: ids.sectionId, baseVersion: ids.baseVersion, text: text.data, metadata: metadata.data });
    if (!finished.ok) {
      if (finished.reason === "invalid_output") return await fail("invalid_output");
      // The claim was reclaimed (or access ended) while the model worked: nothing of ours was stored.
      // Undo only if the report is still ours (a no-op otherwise) and tell the caller it moved on.
      await fail("stale");
      return { ok: false, kind: "conflict" };
    }

    await audit(actor, {
      action: finished.editType === "ai_regenerated_section" ? "report.regenerated" : "report.generated",
      resourceType: "report_version",
      resourceId: finished.versionId,
      metadata: {
        role: session.role,
        mode: "stub",
        from_status: claimed.fromStatus,
        model: metadata.data.model,
        latency_ms: metadata.data.latencyMs,
        ...(metadata.data.inputTokens !== null ? { input_tokens: metadata.data.inputTokens } : {}),
        ...(metadata.data.outputTokens !== null ? { output_tokens: metadata.data.outputTokens } : {}),
        ...jobMeta,
      },
    });
    return { ok: true, section: { id: ids.sectionId, version: finished.version, editType: finished.editType, text: text.data }, versionId: finished.versionId };
  } catch {
    return await fail("internal");
  }
}

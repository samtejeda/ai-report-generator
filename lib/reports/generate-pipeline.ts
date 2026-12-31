import { extractionCacheKey, PipelineError, runPipeline, toGenerationFailure, type PipelineResult } from "@/lib/ai/inference";
import { AUDIT_MISSING_FIELDS, audit } from "@/lib/audit";
import type { SessionContext } from "@/lib/auth/session";
import { failGeneration, finishGeneration, type FromStatus } from "@/lib/db/report-generate";
import { readReportNotes, setNotesExtraction } from "@/lib/db/report-notes";
import { claimAtProceed, precheckGeneration, recordFailure, type PrecheckResult, type ProceedClaim } from "@/lib/db/report-generate-pipeline";
import { generatedTextSchema } from "./content";
import { REAL_BUDGET_MS, REAL_CALL_TIMEOUT_MS } from "./generation-limits";
import { llmMetadataSchema, type GenerationFailure } from "./generation";

/**
 * One REAL-mode section generation, start to finish: filter, extract, generate (lib/ai), then the
 * result stored. The route calls this for `INFERENCE_MODE=real`; the stub keeps lib/reports/
 * generate-section.ts. This is the one file outside lib/ai that calls the pipeline, and it reaches
 * it through lib/ai/inference.ts only (lib/ai/boundary.test.ts keeps that true).
 *
 * The notes are the psychologist's own text: sent with the request or, when the request carries none, read
 * from the report's stored notes (report_notes; the body wins when both exist). Held in memory for this call
 * and never logged, audited, put in llm_metadata or returned. What leaves the app for the model is built inside
 * lib/ai from the notes and from the methodology version the REPORT pinned (read from the database
 * through the tenant layer), to the practice's own allow-listed endpoint and nowhere else. No
 * cloud model, no fallback: any failure ends in an error with a fixed code.
 *
 * Extraction cache (Sam, 2026-11-25; only when the notes are the STORED ones, never for text sent in the body):
 * the extract pass is skipped when report_notes holds an extraction whose key equals
 * extractionCacheKey(notes, models), that is, made from exactly these notes, this extract prompt version
 * and this extract model. A fresh, validated extraction is stored (compare-and-set on the text, so it is
 * never attached to text it was not made from). The extraction is raw client-derived content: it stays in
 * report_notes and is never returned, audited, logged, put in llm_metadata or put in an error. A failed
 * cache write never fails the run; it logs one fixed event with a closed reason.
 *
 * Two steps for thin notes (Sam, 2026-11-09, PROGRESS decisions row 17):
 *   1st call: if the filter finds the notes thin, NOTHING is generated, the report is left exactly
 *             as it was, and the answer is `needs_confirmation` with the categories that are missing.
 *   2nd call with `confirm: true`: the run goes on and writes the section with `[Please provide]`
 *             where the notes do not support it, `insufficient_input` flagged, never invented detail.
 *
 * Regenerate (Sam, 2026-11-14): on a `generated` report this also fills another empty section, or adds a NEW
 * version above a section that has text (`baseVersion + 1`, `ai_regenerated_section`; nothing is overwritten).
 * The request names the version the person saw (`baseVersion`), checked at the precheck, at the claim and at
 * the finish. A person's own edit is replaced only with `replaceEdited: true` (asked first, before any model
 * call or quota). The model never sees the old text: a regenerate runs from the notes alone. A failed run
 * returns the report to the status it was claimed from (`generated` stays `generated`, text untouched).
 *
 * The report is claimed (draft|error|generated -> generating) only after the filter, in the pipeline's
 * `onProceed` hook, so a warning never leaves it generating. From the claim on, whatever goes wrong
 * ends in `error` in one guarded transaction; if even that cannot be written, the lease in
 * generation-limits.ts lets the next request reclaim the report. A failure before the claim writes
 * its audit row alone.
 */

export type PipelineGenerateOutcome =
  | { ok: true; outcome: "generated"; section: { id: string; version: number; editType: "ai_generated" | "ai_regenerated_section"; text: string }; flags: PipelineResult["section"]["flags"] }
  | { ok: true; outcome: "needs_confirmation"; reason: "thin_notes"; reportStatus: FromStatus; missing: PipelineResult["missingFields"]; sensitive: boolean }
  | { ok: true; outcome: "needs_confirmation"; reason: "edited_text"; reportStatus: "generated" }
  | { ok: false; kind: "not_found" | "conflict" | "not_configured" | "notes_missing" }
  | { ok: false; kind: "rate_limited"; retryAfterSeconds: number }
  | { ok: false; kind: "failed"; reason: GenerationFailure };

/** Thrown from the pipeline's hook when the claim is refused; carried out as is (the pipeline does not reword it). */
class ClaimRefused extends Error {
  constructor(readonly claim: Extract<ProceedClaim, { ok: false }>) {
    super("claim refused");
  }
}

/**
 * The pipeline's `onExtracted` hook: stores the fresh extraction for exactly these notes under `key`. A store
 * error or an extraction the data layer refuses (too large) throws, so lib/ai reports it as a failed write
 * (it swallows the error); the closed reason is kept for the one log line. "stale" (the person changed or
 * cleared the notes meanwhile), a finalized report or a missing row are normal races: nothing stored, no error.
 */
function cacheStore(session: SessionContext, reportId: string, notes: string, key: string, note: (problem: "store_error" | "invalid") => void) {
  return async (extracted: unknown): Promise<void> => {
    let result;
    try {
      result = await setNotesExtraction(session, { reportId, notes, extracted, key });
    } catch {
      note("store_error");
      throw new Error("cache write failed"); // fixed text: the cause may carry content
    }
    if (!result.ok && result.reason === "invalid") {
      note("invalid");
      throw new Error("cache write refused");
    }
  };
}

const sum = (values: (number | null)[]): number | undefined => (values.some((v) => v !== null) ? values.reduce<number>((a, v) => a + (v ?? 0), 0) : undefined);

/** The notes and the stored extraction for a run that uses the report's stored notes. Never logged or returned. */
export type PipelineNotes = { notes: string; storedExtraction: { extracted: unknown; key: string } | null; notesAreStored: boolean };

/** What the shared body needs once the request has been checked (by `precheckGeneration`, or by the async runner's own re-check). */
export type PipelineRunSetup = {
  session: SessionContext;
  ids: { reportId: string; sectionId: string };
  /** The checked request: the endpoint and models, the report's pinned methodology version and the section to write. */
  pre: Extract<PrecheckResult, { ok: true }>;
  input: { confirm: boolean; baseVersion: number; replaceEdited: boolean } & PipelineNotes;
  /** The async job this run belongs to: written to the audit rows it makes (`job_id`) and nowhere else. */
  jobId?: string;
  /** Called after the filter (the claim) and after a fresh extraction: where the async runner refreshes its lease clock. Never throws into the run. */
  onProgress?: () => void;
};

/**
 * What the shared body reports. A superset of `PipelineGenerateOutcome`: a generated run also names its version row
 * (the async job records it), and every failure says whether its `report.generation_failed` row is already written
 * (`recorded`: any failure from the claim on, and the missing-methodology one; a refused claim writes nothing, as
 * before). The sync entry point drops both extras, so its answers are exactly what they were.
 */
export type PipelineRunOutcome =
  | { ok: true; outcome: "generated"; section: { id: string; version: number; editType: "ai_generated" | "ai_regenerated_section"; text: string }; flags: PipelineResult["section"]["flags"]; versionId: string }
  | Extract<PipelineGenerateOutcome, { ok: true; outcome: "needs_confirmation" }>
  | { ok: false; kind: "not_found" | "conflict" | "not_configured"; recorded: boolean }
  | { ok: false; kind: "rate_limited"; retryAfterSeconds: number; recorded: false }
  | { ok: false; kind: "failed"; reason: GenerationFailure; recorded: true };

/**
 * Filter, claim, extract, generate, store: everything after the checks, shared by the sync route
 * (`generateSectionWithPipeline`) and the async runner (lib/reports/generation-runner.ts), so the two cannot
 * drift apart. It never throws: whatever goes wrong ends in an outcome, and from the claim on the report is
 * returned to the status it was claimed from.
 */
export async function runPipelineBody(setup: PipelineRunSetup): Promise<PipelineRunOutcome> {
  const { session, ids, pre, jobId } = setup;
  const { notes, storedExtraction, notesAreStored } = setup.input;
  const input = setup.input;
  const actor = { organizationId: session.organizationId, actorUserId: session.userId };
  const target = { ...ids, baseVersion: input.baseVersion, replaceEdited: input.replaceEdited };
  const jobMeta: Record<string, string> = jobId ? { job_id: jobId } : {};
  const progress = () => {
    try {
      setup.onProgress?.();
    } catch {
      // A lease-clock refresh must never end a run.
    }
  };

  // The cache key for these notes and the models this run uses; null when the notes are not the stored ones
  // (or the key cannot be made: then the run simply extracts). Never logged.
  let cacheKey: string | null = null;
  if (notesAreStored) {
    try {
      cacheKey = extractionCacheKey(notes, pre.models);
    } catch {
      cacheKey = null;
    }
  }
  const cachedExtraction = cacheKey !== null && storedExtraction !== null && storedExtraction.key === cacheKey ? storedExtraction.extracted : undefined;
  // Why a cache write failed, from a closed list; set by the hook below, logged once after the run.
  let cacheWriteProblem: "store_error" | "invalid" | null = null;
  const storeExtraction = cacheKey === null ? undefined : cacheStore(session, ids.reportId, notes, cacheKey, (p) => void (cacheWriteProblem = p));

  // The status the claim moved the report out of, once it has (what a regenerate or a failure is recorded against).
  let claimedFrom: FromStatus | null = null;

  // Ends a failed run: from the claim on, back to the status it was claimed from (`generated` or `error`) with the failure row; before it, the row alone.
  const fail = async (reason: GenerationFailure): Promise<PipelineRunOutcome> => {
    try {
      if (claimedFrom) await failGeneration(session, { reportId: ids.reportId, reason, mode: "real", ...(jobId ? { jobId } : {}) });
      else await recordFailure(session, { reportId: ids.reportId, reason, fromStatus: pre.status, ...(jobId ? { jobId } : {}) });
    } catch {
      // Nothing more can be done here; the lease frees the report. Code only, no payload.
      console.error(JSON.stringify({ event: "generation_fail_write_failed", reason }));
    }
    return { ok: false, kind: "failed", reason, recorded: true };
  };

  try {
    let result: PipelineResult;
    try {
      result = await runPipeline(
        { organizationId: session.organizationId },
        { templates: [pre.template], sectionKey: pre.sectionKey, notes },
        {
          mode: "real",
          endpoint: pre.baseUrl,
          models: pre.models,
          budgetMs: REAL_BUDGET_MS,
          callTimeoutMs: REAL_CALL_TIMEOUT_MS,
          // The report's own methodology version, not whatever the template has active today.
          methodologyPromptId: pre.methodologyPromptId,
          proceedIfInsufficient: input.confirm,
          ...(cacheKey !== null ? { cachedExtraction, onExtracted: wrapProgress(storeExtraction, progress) } : {}),
          onProceed: async () => {
            const claim = await claimAtProceed(session, target);
            if (!claim.ok) throw new ClaimRefused(claim);
            claimedFrom = claim.fromStatus;
            progress();
          },
        },
      );
    } catch (error) {
      if (error instanceof ClaimRefused) {
        const c = error.claim;
        if (c.reason === "busy") return { ok: false, kind: "rate_limited", retryAfterSeconds: c.retryAfterSeconds, recorded: false };
        return { ok: false, kind: c.reason === "not_found" ? "not_found" : "conflict", recorded: false };
      }
      if (error instanceof PipelineError && error.code === "methodology_unavailable") {
        // No usable methodology for this report: a configuration problem, found before any model was asked.
        await fail("invalid_config");
        return { ok: false, kind: "not_configured", recorded: true };
      }
      return await fail(error instanceof PipelineError ? toGenerationFailure(error.code) : "internal");
    }

    // A cache write that failed did not fail the run. One fixed event, a closed reason, nothing else.
    if (result.extractCacheWriteFailed) console.error(JSON.stringify({ event: "extract_cache_write_failed", reason: cacheWriteProblem ?? "store_error" }));

    // The filter found the notes thin and the person has not confirmed: nothing was generated and the
    // report is untouched. Say what is missing (category names from a closed list, never notes or model words).
    if (!claimedFrom) {
      if (result.outcome !== "insufficient_input") return await fail("internal");
      const filter = result.passes.find((p) => p.pass === "filter");
      const sensitive = result.section.flags.includes("sensitive_content_detected");
      const missing = result.missingFields.filter((f) => (AUDIT_MISSING_FIELDS as readonly string[]).includes(f));
      await audit(actor, {
        action: "report.generation_warned",
        resourceType: "report_generation",
        resourceId: ids.reportId,
        metadata: {
          role: session.role,
          mode: "real",
          from_status: pre.status,
          ...(filter ? { model: filter.model, latency_ms: filter.latencyMs } : {}),
          ...(missing.length > 0 ? { missing: missing.join(",") } : {}),
          ...(sensitive ? { flags: "sensitive_content_detected" } : {}),
          ...jobMeta,
        },
      });
      return { ok: true, outcome: "needs_confirmation", reason: "thin_notes", reportStatus: pre.status, missing, sensitive };
    }

    // Claimed: store what came back. It is untrusted until it has passed the same checks as text a person may save.
    // (An unconfirmed run whose generate pass itself reports too little input comes back as `[Please provide]`
    // with the flag, and is stored as that: the filter and the writer disagreed, and the person sees the flag.)
    const text = generatedTextSchema.safeParse(result.section.content);
    const metadata = result.methodologyPromptId
      ? llmMetadataSchema.safeParse({ mode: "real", methodologyPromptId: result.methodologyPromptId, passes: result.passes, flags: result.section.flags, extractCached: result.extractCached, costUsd: 0 })
      : null;
    if (!text.success || !metadata?.success) return await fail("invalid_output");

    const finished = await finishGeneration(session, { ...ids, baseVersion: input.baseVersion, text: text.data, metadata: metadata.data });
    if (!finished.ok) {
      if (finished.reason === "invalid_output") return await fail("invalid_output");
      // The claim was reclaimed (or access ended) while the model worked: nothing of ours was stored.
      // Undo only if the report is still ours (a no-op otherwise) and tell the caller it moved on.
      await fail("stale");
      return { ok: false, kind: "conflict", recorded: true };
    }

    const last = result.passes[result.passes.length - 1];
    const inputTokens = sum(result.passes.map((p) => p.inputTokens));
    const outputTokens = sum(result.passes.map((p) => p.outputTokens));
    await audit(actor, {
      action: finished.editType === "ai_regenerated_section" ? "report.regenerated" : "report.generated",
      resourceType: "report_version",
      resourceId: finished.versionId,
      metadata: {
        role: session.role,
        mode: "real",
        from_status: claimedFrom,
        model: last.model,
        latency_ms: result.passes.reduce((a, p) => a + p.latencyMs, 0),
        ...(inputTokens !== undefined ? { input_tokens: inputTokens } : {}),
        ...(outputTokens !== undefined ? { output_tokens: outputTokens } : {}),
        ...(result.section.flags.length > 0 ? { flags: result.section.flags.join(",") } : {}),
        ...jobMeta,
      },
    });
    return { ok: true, outcome: "generated", section: { id: ids.sectionId, version: finished.version, editType: finished.editType, text: text.data }, flags: result.section.flags, versionId: finished.versionId };
  } catch {
    return await fail("internal");
  }
}

/** The extraction-cache hook with a progress call after it (a fresh extraction is the end of a pass). */
function wrapProgress(store: ((extracted: unknown) => Promise<void>) | undefined, progress: () => void) {
  if (!store) return undefined;
  return async (extracted: unknown): Promise<void> => {
    try {
      await store(extracted);
    } finally {
      progress();
    }
  };
}

export async function generateSectionWithPipeline(
  session: SessionContext,
  ids: { reportId: string; sectionId: string },
  input: { notes?: string; confirm: boolean; baseVersion: number; replaceEdited: boolean },
): Promise<PipelineGenerateOutcome> {
  const target = { ...ids, baseVersion: input.baseVersion, replaceEdited: input.replaceEdited };

  // The notes: the request's, else the report's stored ones (read through the visibility rule, so a report the
  // caller may not see is the same not-found before anything is counted or written). Never logged or returned.
  let notes = input.notes;
  // The stored extraction, only when the notes themselves are the stored ones (a body with its own text neither reads nor writes the cache).
  let storedExtraction: { extracted: unknown; key: string } | null = null;
  const notesAreStored = notes === undefined;
  if (notes === undefined) {
    try {
      const stored = await readReportNotes(session, ids.reportId);
      if (!stored.ok) return { ok: false, kind: "not_found" };
      notes = stored.notes?.content;
      storedExtraction = stored.notes?.extraction ?? null;
    } catch {
      return { ok: false, kind: "failed", reason: "internal" }; // ReportNotesStoreError: a code, no text
    }
  }

  const pre = await precheckGeneration(session, { ...target, notesAvailable: notes !== undefined });
  if (!pre.ok) {
    if (pre.reason === "notes_missing") return { ok: false, kind: "notes_missing" };
    if (pre.reason === "edited_text") return { ok: true, outcome: "needs_confirmation", reason: "edited_text", reportStatus: "generated" };
    if (pre.reason === "rate_limited" || pre.reason === "busy") return { ok: false, kind: "rate_limited", retryAfterSeconds: pre.retryAfterSeconds };
    return { ok: false, kind: pre.reason === "not_generatable" ? "conflict" : pre.reason };
  }

  const run = await runPipelineBody({
    session,
    ids,
    pre,
    input: { confirm: input.confirm, baseVersion: input.baseVersion, replaceEdited: input.replaceEdited, notes: notes ?? "", storedExtraction, notesAreStored },
  });
  return toSyncOutcome(run);
}

/** The sync answer: the body's outcome without the extras the async runner needs (the version id, whether a failure row exists). */
function toSyncOutcome(run: PipelineRunOutcome): PipelineGenerateOutcome {
  if (!run.ok) {
    if (run.kind === "rate_limited") return { ok: false, kind: "rate_limited", retryAfterSeconds: run.retryAfterSeconds };
    if (run.kind === "failed") return { ok: false, kind: "failed", reason: run.reason };
    return { ok: false, kind: run.kind };
  }
  if (run.outcome === "generated") return { ok: true, outcome: "generated", section: run.section, flags: run.flags };
  return run;
}

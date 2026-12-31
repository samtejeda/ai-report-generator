import { readErrorCode, type ApiFailure } from "@/lib/admin/api-call";
import { GENERATION_ROUTE_MAX_SECONDS, GENERATION_STUB_ROUTE_SECONDS } from "@/lib/reports/generation-limits";

/**
 * The one way the report page calls the generate route from the browser. It returns what the page
 * needs to decide the next step and nothing else:
 *  - the HTTP status, the error `code` (our fixed vocabulary from lib/api/respond.ts) and the
 *    `Retry-After` number on a failure, never the server's message text;
 *  - on success only the stored version number and the review flags (a closed list);
 *  - for the two "needs_confirmation" answers only the reason, the missing categories (a closed
 *    list) and the sensitive boolean.
 * The generated TEXT in the response is never read into the page's state: the page re-reads the
 * stored text from the database. The request carries no session notes at all (the server reads the
 * stored ones). `failure: null` means the request never arrived;
 * `{ status: 0, code: "timeout" }` means the browser gave up waiting. Nothing here is a gate.
 *
 * Two answers exist (API.md, "Async generation"). 200 is the synchronous shape above, handled
 * exactly as before. 202 `{data:{status:"queued", pollAfterSeconds}}` (the server runs with
 * GENERATION_ASYNC=on) means a job was queued: the answer is `queued` and the caller starts the poll
 * (lib/reports/generation-poll.ts). The page cannot know which one it will get, so it handles both.
 */

/** Closed lists, mirrored from lib/ai/pipeline/schemas.ts (a test keeps them equal; that file is server code). */
export const REVIEW_FLAGS = ["insufficient_input", "sensitive_content_detected", "low_confidence_interpretation"] as const;
export type ReviewFlag = (typeof REVIEW_FLAGS)[number];
export const MISSING_CATEGORIES = ["observations", "test_scores", "quotes", "family_context"] as const;
export type MissingCategory = (typeof MISSING_CATEGORIES)[number];

/**
 * What the request carries. `confirm` is real-mode only (the stub's strict body refuses it). The
 * session notes are NOT part of it: the server reads the stored notes (API.md, "Session notes").
 */
export type GenerateBody = { baseVersion: number; replaceEdited?: true; confirm?: true };

export type GenerateAnswer =
  | { kind: "generated"; version: number | null; flags: ReviewFlag[] }
  | { kind: "thin_notes"; missing: MissingCategory[]; sensitive: boolean }
  | { kind: "edited_text" }
  /** 202: a job was queued; poll for its end. Nothing was generated yet. */
  | { kind: "queued"; pollAfterSeconds: number }
  | { kind: "failed"; failure: ApiFailure | null; retryAfterSeconds: number | null };

/** The stub request is expected to end within its own limit; the browser waits a little longer than that, then lets go. */
export const BROWSER_WAIT_MS = (GENERATION_STUB_ROUTE_SECONDS + 5) * 1000;
/** A real run is allowed up to the route's own 300 s; the browser waits a margin longer, then lets go. */
export const REAL_BROWSER_WAIT_MS = (GENERATION_ROUTE_MAX_SECONDS + 10) * 1000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Whole seconds from a Retry-After header, or null when it is missing or not a positive number. */
export function parseRetryAfter(value: string | null): number | null {
  if (value === null || !/^\d{1,6}$/.test(value.trim())) return null;
  const seconds = Number(value.trim());
  return seconds >= 1 ? seconds : null;
}

/** The first poll waits what the server says, within sane bounds (the answer carries 2). */
const DEFAULT_POLL_AFTER_SECONDS = 2;
const MAX_POLL_AFTER_SECONDS = 30;

const failed = (failure: ApiFailure | null, retryAfterSeconds: number | null = null): GenerateAnswer => ({ kind: "failed", failure, retryAfterSeconds });

/** Reads the 200 body against the closed vocabulary; anything else is "unreadable" (a generic failure). */
export function parseGenerateAnswer(json: unknown): GenerateAnswer {
  const data = (json as { data?: Record<string, unknown> } | null)?.data;
  if (!data || typeof data !== "object") return failed({ status: 0, code: "unreadable" });
  if (data.outcome === "needs_confirmation") {
    if (data.reason === "edited_text") return { kind: "edited_text" };
    if (data.reason === "thin_notes") {
      const missing = Array.isArray(data.missing) ? MISSING_CATEGORIES.filter((c) => (data.missing as unknown[]).includes(c)) : [];
      return { kind: "thin_notes", missing, sensitive: data.sensitive === true };
    }
    return failed({ status: 0, code: "unreadable" });
  }
  const section = data.section as { version?: unknown } | undefined;
  if (!section || typeof section !== "object") return failed({ status: 0, code: "unreadable" });
  const flags = Array.isArray(data.flags) ? REVIEW_FLAGS.filter((f) => (data.flags as unknown[]).includes(f)) : [];
  return { kind: "generated", version: typeof section.version === "number" && Number.isInteger(section.version) ? section.version : null, flags };
}

/** Reads the 202 body: only `status: "queued"` and a small whole number of seconds are taken from it. */
export function parseQueuedAnswer(json: unknown): GenerateAnswer {
  const data = (json as { data?: Record<string, unknown> } | null)?.data;
  if (!data || typeof data !== "object" || data.status !== "queued") return failed({ status: 0, code: "unreadable" });
  const after = data.pollAfterSeconds;
  const pollAfterSeconds = typeof after === "number" && Number.isInteger(after) && after >= 1 && after <= MAX_POLL_AFTER_SECONDS ? after : DEFAULT_POLL_AFTER_SECONDS;
  return { kind: "queued", pollAfterSeconds };
}

export async function callGenerateSection(reportId: string, sectionId: string, body: GenerateBody, realMode = false): Promise<GenerateAnswer> {
  // Ids come from the page, but a path is only ever built from something shaped like an id.
  if (!UUID.test(reportId) || !UUID.test(sectionId)) return failed({ status: 400, code: "validation_failed" });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), realMode ? REAL_BROWSER_WAIT_MS : BROWSER_WAIT_MS);
  try {
    let res: Response;
    try {
      res = await fetch(`/api/reports/${reportId}/sections/${sectionId}/generate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
    } catch {
      return failed(controller.signal.aborted ? { status: 0, code: "timeout" } : null);
    }
    if (res.ok) {
      try {
        const json: unknown = await res.json();
        return res.status === 202 ? parseQueuedAnswer(json) : parseGenerateAnswer(json);
      } catch {
        return failed({ status: 0, code: "unreadable" });
      }
    }
    const code = await readErrorCode(res);
    return failed({ status: res.status, code }, parseRetryAfter(res.headers.get("retry-after")));
  } finally {
    clearTimeout(timer);
  }
}

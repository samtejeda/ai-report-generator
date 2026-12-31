import { readErrorCode, type ApiFailure } from "@/lib/admin/api-call";
import { MISSING_CATEGORIES, parseRetryAfter, REVIEW_FLAGS, type GenerateAnswer } from "@/lib/reports/generate-call";
import { GENERATION_LEASE_SECONDS, GENERATION_POLL_AFTER_SECONDS } from "@/lib/reports/generation-limits";

/**
 * The browser's side of async generation (GENERATION_ASYNC=on; docs/ASYNC-GENERATION.md section 4,
 * API.md "Async generation"): read `GET /api/reports/{id}/generation` and wait for the job to end.
 * Everything is reduced to what the page needs and nothing else:
 *  - a job's status, its result and failure codes (closed lists), the section id, the stored version
 *    number, and the thin-notes categories and flags (closed lists, re-filtered here);
 *  - never a job id (the server sends none), never text. The generated text is re-read by the page
 *    (router.refresh), never taken from a poll.
 * At the end the job becomes the SAME `GenerateAnswer` the synchronous route gives, so the page's
 * one set of rules and sentences (generate-flow.ts, generate-messages.ts) serves both. Nothing here
 * logs, stores or puts anything in an address, and nothing is a gate (the route re-checks it all).
 */

/** The first 30 s are polled every 2 s (the number the 202 answer carries), after that every 5 s. */
export const POLL_FAST_MS = GENERATION_POLL_AFTER_SECONDS * 1000;
export const POLL_FAST_WINDOW_MS = 30_000;
export const POLL_SLOW_MS = 5000;
/** The lease (360 s) plus a margin: a run with no end by then is shown as "taking longer than expected". */
export const POLL_GIVE_UP_MS = (GENERATION_LEASE_SECONDS + 30) * 1000;
/** Failed polls in a row (no answer, or a 5xx) that are retried quietly before the page says it cannot reach the server. */
export const POLL_MAX_FAILURES = 3;
/** One poll that gets no answer is let go after this long and counted as a failed try. */
export const POLL_REQUEST_TIMEOUT_MS = 15_000;
/** Two polls are never closer than this, however slow the answer was (the limit is 60 a minute). */
export const POLL_MIN_GAP_MS = 1000;
/** A Retry-After longer than this is not waited out in one go (the loop checks again after it). */
export const POLL_MAX_RETRY_AFTER_MS = 60_000;

const JOB_STATUSES = ["queued", "running", "succeeded", "failed"] as const;
const RESULT_CODES = ["generated", "needs_confirmation_thin", "needs_confirmation_edited", "failed"] as const;
/** Mirrors JOB_FAILURE_CODES (lib/db/schema/jobs.ts; that is server code); generation-poll.test.ts keeps them equal. */
export const JOB_FAILURE_CODE_LIST = [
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
type JobFailureCode = (typeof JOB_FAILURE_CODE_LIST)[number];
type JobStatus = (typeof JOB_STATUSES)[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The closed view the poll returns (API.md). */
export type JobView = {
  status: JobStatus;
  resultCode: (typeof RESULT_CODES)[number] | null;
  failureCode: JobFailureCode | null;
  sectionId: string;
  version: number | null;
  missing: ReturnType<typeof filterMissing>;
  sensitive: boolean;
  flags: ReturnType<typeof filterFlags>;
  /** When the job was queued (ms since the epoch), or null when the server's time is not readable. */
  startedAtMs: number | null;
};

const filterMissing = (v: unknown) => (Array.isArray(v) ? MISSING_CATEGORIES.filter((c) => v.includes(c)) : []);
const filterFlags = (v: unknown) => (Array.isArray(v) ? REVIEW_FLAGS.filter((f) => v.includes(f)) : []);
const oneOf = <T extends string>(list: readonly T[], v: unknown): T | null => (typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : null);

/** `null` is "the report never had a job"; `"unreadable"` is anything that does not fit the closed shape. */
export function parseJobView(json: unknown): JobView | null | "unreadable" {
  const data = (json as { data?: unknown } | null)?.data;
  if (data === null) return null;
  if (!data || typeof data !== "object") return "unreadable";
  const d = data as Record<string, unknown>;
  const status = oneOf(JOB_STATUSES, d.status);
  if (!status || typeof d.sectionId !== "string" || !UUID.test(d.sectionId)) return "unreadable";
  const started = typeof d.startedAt === "string" ? Date.parse(d.startedAt) : Number.NaN;
  return {
    status,
    resultCode: oneOf(RESULT_CODES, d.resultCode),
    failureCode: oneOf(JOB_FAILURE_CODE_LIST, d.failureCode),
    sectionId: d.sectionId,
    version: typeof d.version === "number" && Number.isInteger(d.version) ? d.version : null,
    missing: filterMissing(d.missing),
    sensitive: d.sensitive === true,
    flags: filterFlags(d.flags),
    startedAtMs: Number.isFinite(started) ? started : null,
  };
}

export const isActive = (job: JobView): boolean => job.status === "queued" || job.status === "running";

/**
 * A job's failure code as the failure the synchronous route would have reported for the same thing
 * (lib/reports/generation.ts `failureStatus`: a timeout is 504, our own bug 500, other model trouble
 * 502; a section that moved on is the 409 "changed while you were working"), so the SAME sentence is
 * shown. The three codes only a job has stay status 0 with their own code (generateErrorMessage).
 */
export function failureForJobCode(code: JobFailureCode | null): ApiFailure {
  switch (code) {
    case "timeout":
      return { status: 504, code: "inference_failed" };
    case "internal":
    case null:
      return { status: 500, code: "internal_error" };
    case "stale":
      return { status: 409, code: "conflict" };
    case "interrupted":
    case "access_ended":
    case "config_changed":
      return { status: 0, code };
    default:
      return { status: 502, code: "inference_failed" };
  }
}

/** A finished job as the answer the page already understands; `null` while it is still queued or running. */
export function jobToAnswer(job: JobView): GenerateAnswer | null {
  if (isActive(job)) return null;
  if (job.status === "failed") return { kind: "failed", failure: failureForJobCode(job.failureCode), retryAfterSeconds: null };
  switch (job.resultCode) {
    case "generated":
      return { kind: "generated", version: job.version, flags: job.flags };
    case "needs_confirmation_thin":
      return { kind: "thin_notes", missing: job.missing, sensitive: job.sensitive };
    case "needs_confirmation_edited":
      return { kind: "edited_text" };
    default:
      return { kind: "failed", failure: { status: 0, code: "unreadable" }, retryAfterSeconds: null };
  }
}

export type PollRead =
  | { kind: "job"; job: JobView | null }
  | { kind: "rate_limited"; retryAfterSeconds: number | null }
  | { kind: "failed"; failure: ApiFailure | null }
  | { kind: "aborted" };

/**
 * One read of the poll. `failure: null` is "no answer at all". The server's message text is never
 * read. Aborting `signal` (the page left) ends it with `aborted` and no further work.
 */
export async function readGenerationOnce(reportId: string, signal: AbortSignal): Promise<PollRead> {
  if (!UUID.test(reportId)) return { kind: "failed", failure: { status: 400, code: "validation_failed" } };
  if (signal.aborted) return { kind: "aborted" };
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal.addEventListener("abort", onAbort);
  const timer = setTimeout(() => controller.abort(), POLL_REQUEST_TIMEOUT_MS);
  try {
    let res: Response;
    try {
      res = await fetch(`/api/reports/${reportId}/generation`, { method: "GET", cache: "no-store", signal: controller.signal });
    } catch {
      return signal.aborted ? { kind: "aborted" } : { kind: "failed", failure: null };
    }
    if (res.ok) {
      try {
        const job = parseJobView(await res.json());
        return job === "unreadable" ? { kind: "failed", failure: { status: 0, code: "unreadable" } } : { kind: "job", job };
      } catch {
        return signal.aborted ? { kind: "aborted" } : { kind: "failed", failure: { status: 0, code: "unreadable" } };
      }
    }
    if (res.status === 429) return { kind: "rate_limited", retryAfterSeconds: parseRetryAfter(res.headers.get("retry-after")) };
    return { kind: "failed", failure: { status: res.status, code: await readErrorCode(res) } };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** Waits `ms`; false if `signal` aborted first. The timer is cleared on abort, so none is left behind. */
export function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve(false);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** The wait before the next poll: 2 s for the first 30 s of the run, 5 s after. */
export const cadenceMs = (elapsedMs: number): number => (elapsedMs < POLL_FAST_WINDOW_MS ? POLL_FAST_MS : POLL_SLOW_MS);

/** A transient failure: no answer at all, a status 0 (unreadable) or a 5xx. Everything else (400, 401, 403, 404) will not pass by retrying. */
const transient = (failure: ApiFailure | null): boolean => failure === null || failure.status === 0 || failure.status >= 500;

export type WatchEnd = { kind: "ended"; sectionId: string | null; answer: GenerateAnswer } | { kind: "aborted" };

const ended = (answer: GenerateAnswer, sectionId: string | null = null): WatchEnd => ({ kind: "ended", sectionId, answer });
const gaveUp = (failure: ApiFailure | null): GenerateAnswer => ({ kind: "failed", failure, retryAfterSeconds: null });

/**
 * Polls until the job ends, then returns what the page shows. `originMs` is when the run began (now
 * for a fresh 202, the job's own queued time when the page was reopened mid-run), so the give-up
 * clock and the elapsed text agree. Rules:
 *  - 2 s apart for the first 30 s, then 5 s; the first wait is `firstDelayMs`;
 *  - stops on succeeded or failed, or on `data: null` (a failure: a job was just queued);
 *  - 429: waits the Retry-After (at least the usual gap, at most a minute) and does not count it as a failure;
 *  - no answer or a 5xx: retried quietly, `POLL_MAX_FAILURES` in a row, then the "could not reach the server" message;
 *  - no end after `POLL_GIVE_UP_MS`: "Taking longer than expected. Try again.";
 *  - `signal` aborted (the page left): returns `aborted` at once and no timer is left.
 */
export async function watchGeneration(input: { reportId: string; signal: AbortSignal; originMs: number; firstDelayMs: number }): Promise<WatchEnd> {
  const { reportId, signal, originMs } = input;
  let delay = input.firstDelayMs;
  let failures = 0;
  for (;;) {
    if (!(await sleep(delay, signal))) return { kind: "aborted" };
    const elapsed = Date.now() - originMs;
    if (elapsed >= POLL_GIVE_UP_MS) return ended(gaveUp({ status: 0, code: "poll_timeout" }));
    const sentAt = Date.now();
    const read = await readGenerationOnce(reportId, signal);
    if (read.kind === "aborted" || signal.aborted) return { kind: "aborted" };
    // "Every 2 s" is start to start: the time the answer took counts, but two polls are never closer than a second.
    const usual = Math.max(POLL_MIN_GAP_MS, cadenceMs(Date.now() - originMs) - (Date.now() - sentAt));
    if (read.kind === "rate_limited") {
      delay = Math.min(POLL_MAX_RETRY_AFTER_MS, Math.max(usual, (read.retryAfterSeconds ?? 0) * 1000));
      continue;
    }
    if (read.kind === "failed") {
      // A refusal (400, 401, 403, 404) will not pass by retrying: its own sentence. Anything else that kept failing is "could not reach the server".
      if (!transient(read.failure)) return ended(gaveUp(read.failure));
      if (++failures > POLL_MAX_FAILURES) return ended(gaveUp(null));
      delay = usual;
      continue;
    }
    failures = 0;
    if (read.job === null) return ended(gaveUp({ status: 0, code: "unreadable" }));
    const answer = jobToAnswer(read.job);
    if (answer) return ended(answer, read.job.sectionId);
    delay = usual;
  }
}

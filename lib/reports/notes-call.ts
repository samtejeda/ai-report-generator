import { parseRetryAfter } from "@/lib/reports/generate-call";
import type { LoadResult, NotesPorts, SaveResult } from "@/lib/reports/notes-autosave";

/**
 * The only way the report page talks to /api/reports/{id}/notes. The server is the store; this
 * sends the text once per request and keeps nothing: no storage, no cookie, no log, and the text
 * is never part of an address (the path holds the report id only, and only when it looks like one).
 * Answers are reduced to what the autosave needs: the stored text on a read, and for a failure
 * only whether retrying can help. The server's message text is never read.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A request that hangs would hold "one at a time" forever; it is let go and counted as a failed try. */
export const NOTES_REQUEST_TIMEOUT_MS = 30_000;

export const notesUrl = (reportId: string): string => `/api/reports/${reportId}/notes`;

/**
 * What a failed save means. A limit, a server problem or no answer may pass, so they are retried
 * (429 with its Retry-After). 409 is the finalized report. Everything else (400 blank, too long or
 * not accepted; 401 and 403 signed out or refused; 404 gone) will not pass by retrying.
 */
export function classifySaveFailure(status: number | null, retryAfterSeconds: number | null): SaveResult {
  if (status === 409) return { ok: false, kind: "closed" };
  if (status === null || status === 0 || status === 429 || status >= 500) return { ok: false, kind: "retry", retryAfterSeconds: status === 429 ? retryAfterSeconds : null };
  return { ok: false, kind: "stop" };
}

export function classifyLoadFailure(status: number | null): LoadResult {
  const transient = status === null || status === 0 || status === 429 || status >= 500;
  return { ok: false, permanent: !transient };
}

async function request(reportId: string, method: "GET" | "PUT" | "DELETE", body?: { content: string }): Promise<{ res: Response } | { res: null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), NOTES_REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(notesUrl(reportId), {
      method,
      cache: "no-store",
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
      signal: controller.signal,
    });
    return { res };
  } catch {
    return { res: null };
  } finally {
    clearTimeout(timer);
  }
}

/** The three calls for one report. A report id that does not look like one never reaches the network. */
export function createNotesPorts(reportId: string): NotesPorts {
  const valid = UUID.test(reportId);
  return {
    async load() {
      if (!valid) return { ok: false, permanent: true };
      const { res } = await request(reportId, "GET");
      if (!res) return classifyLoadFailure(null);
      if (!res.ok) return classifyLoadFailure(res.status);
      try {
        const content = ((await res.json()) as { data?: { content?: unknown } } | null)?.data?.content;
        return typeof content === "string" ? { ok: true, content } : { ok: false, permanent: false };
      } catch {
        return { ok: false, permanent: false };
      }
    },
    async save(text) {
      if (!valid) return { ok: false, kind: "stop" };
      const { res } = await request(reportId, "PUT", { content: text });
      if (!res) return classifySaveFailure(null, null);
      if (res.ok) return { ok: true };
      return classifySaveFailure(res.status, parseRetryAfter(res.headers.get("retry-after")));
    },
    async remove() {
      if (!valid) return { ok: false };
      const { res } = await request(reportId, "DELETE");
      return { ok: res?.ok === true };
    },
  };
}

import { z } from "zod";
import { readJsonBody } from "@/lib/api/body";
import { jsonError, jsonOk } from "@/lib/api/respond";
import { audit } from "@/lib/audit";
import { guardedRoute } from "@/lib/auth/guard";
import { deleteReportNotes, notesTextProblem, readReportNotes, saveReportNotes } from "@/lib/db/report-notes";
import { MAX_NOTES_CHARS } from "@/lib/reports/generation-limits";
import { NOTES_SAVES_PER_MINUTE } from "@/lib/reports/notes-limits";

const params = z.object({ id: z.uuid() });
// The raw body is bounded before it is parsed: notes may hold multi-byte characters and JSON escapes.
const MAX_BODY_CHARS = MAX_NOTES_CHARS * 6 + 256;
const putBody = z.strictObject({ content: z.string() });

// The psychologist's session notes for one report (Sam, 2026-11-25: kept so they are never retyped). RAW
// CLINICAL TEXT: it is returned only by GET, written only by PUT, and never appears in an audit row, a
// log line, an error body or `llm_metadata`. Owner and an assigned associate only (the data layer also
// refuses an admin); a report the caller may not see, another practice's report and a made-up id are the
// same 404. The cached extraction made from the notes is client text too and is never returned.
//
// NO AUDIT ROW PER READ OR SAVE, ON PURPOSE (Sam, 2026-11-25): opening the report is already audited, and
// an autosave every second or two would only bury real events. Only the FIRST save and a delete that
// removed a row are audited, with the report id, the role and the text length as a number.

export const GET = guardedRoute<{ id: string }>({
  roles: ["owner", "associate"], // REPORT_WRITE_ROLES
  resource: "report",
  handler: async ({ session, params: rawParams }) => {
    const ids = params.safeParse(rawParams);
    if (!ids.success) return jsonError("validation_failed");
    const result = await readReportNotes(session, ids.data.id);
    if (!result.ok) return jsonError("not_found");
    // The extraction itself stays on the server: only whether one exists is said.
    if (!result.notes) return jsonOk({ data: { content: "", hasExtraction: false, updatedAt: null } });
    return jsonOk({ data: { content: result.notes.content, hasExtraction: result.notes.extraction !== null, updatedAt: result.notes.updatedAt } });
  },
});

// Replaces the text. Blank text is a 400 (clearing is DELETE); over 20,000 characters or a NUL is a 400; a
// finalized report keeps no notes (409). Saving the same text again changes nothing. Limit: 90 saves per
// person per minute (429 with Retry-After), counted before the report is looked up.
export const PUT = guardedRoute<{ id: string }>({
  roles: ["owner", "associate"], // REPORT_WRITE_ROLES
  resource: "report",
  handler: async ({ request, session, params: rawParams }) => {
    const ids = params.safeParse(rawParams);
    if (!ids.success) return jsonError("validation_failed");
    const raw = await readJsonBody(request, MAX_BODY_CHARS);
    if (!raw.ok) return jsonError("validation_failed");
    const body = putBody.safeParse(raw.value);
    if (!body.success || notesTextProblem(body.data.content) !== null) return jsonError("validation_failed");

    const result = await saveReportNotes(session, { reportId: ids.data.id, content: body.data.content, savesPerMinute: NOTES_SAVES_PER_MINUTE });
    if (!result.ok) {
      if (result.reason === "not_found") return jsonError("not_found");
      if (result.reason === "rate_limited") return jsonError("rate_limited", { retryAfterSeconds: result.retryAfterSeconds });
      return result.reason === "closed" ? jsonError("conflict") : jsonError("validation_failed");
    }
    if (result.created) {
      await audit(
        { organizationId: session.organizationId, actorUserId: session.userId },
        { action: "report.notes_created", resourceType: "report_notes", resourceId: ids.data.id, metadata: { role: session.role, length: result.notes.length } },
      );
    }
    return jsonOk({ data: { hasExtraction: result.notes.hasExtraction, updatedAt: result.notes.updatedAt } });
  },
});

// "Clear notes": removes the row and the cached extraction with it. Idempotent: no notes (or a finalized
// report, whose notes were already deleted) is a 200 with `deleted: false`.
export const DELETE = guardedRoute<{ id: string }>({
  roles: ["owner", "associate"], // REPORT_WRITE_ROLES
  resource: "report",
  handler: async ({ session, params: rawParams }) => {
    const ids = params.safeParse(rawParams);
    if (!ids.success) return jsonError("validation_failed");
    const result = await deleteReportNotes(session, ids.data.id);
    if (!result.ok) return jsonError("not_found");
    if (result.deleted) {
      await audit(
        { organizationId: session.organizationId, actorUserId: session.userId },
        { action: "report.notes_deleted", resourceType: "report_notes", resourceId: ids.data.id, metadata: { role: session.role, length: result.length } },
      );
    }
    return jsonOk({ data: { deleted: result.deleted } });
  },
});

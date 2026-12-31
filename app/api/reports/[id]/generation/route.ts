import { z } from "zod";
import { jsonError, jsonOk } from "@/lib/api/respond";
import { guardedRoute } from "@/lib/auth/guard";
import { getGenerationStatus } from "@/lib/db/generation-status";

const params = z.object({ id: z.uuid() });

// The status of the report's latest generation job (docs/ASYNC-GENERATION.md, section 4; API.md has the contract).
// The page polls this after a 202 from POST .../generate (GENERATION_ASYNC=on). Closed fields only: status, result and
// failure codes, the section id, the version a finished run stored, the thin-notes categories and flags (closed lists)
// and the time it was queued. No job id, no endpoint, no model, no text. Same visibility as the report read (anything
// not visible is the same 404). Works with the flag off too (it then finds no job).
//
// NO AUDIT ROW, ON PURPOSE (decision 14 extended): see lib/db/generation-status.ts. Do not add one here.
export const GET = guardedRoute<{ id: string }>({
  roles: ["owner", "associate", "admin"],
  resource: "report",
  handler: async ({ session, params: rawParams }) => {
    const parsed = params.safeParse(rawParams);
    if (!parsed.success) return jsonError("validation_failed");
    const result = await getGenerationStatus(session, parsed.data.id);
    if (!result.ok) {
      return result.reason === "rate_limited" ? jsonError("rate_limited", { retryAfterSeconds: result.retryAfterSeconds }) : jsonError("not_found");
    }
    return jsonOk({ data: result.job });
  },
});

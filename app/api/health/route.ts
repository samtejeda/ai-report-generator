import { connection } from "next/server";
import { sql } from "drizzle-orm";
import { getDb } from "@/lib/db";
import { logHealthFailure } from "@/lib/db/pool-errors";
import { getEnv } from "@/lib/env";

// Liveness plus database reachability. Returns no versions, hosts, or error text. On a failure it writes ONE fixed log line
// (error class, a safe code, the shape of the configured host; at most one a minute per process, `lib/db/pool-errors.ts`),
// so a wrong host or password is visible in the service's logs; the response is the same 503 as before.
export async function GET() {
  await connection(); // opt out of prerendering: this must run per request
  try {
    await getDb().execute(sql`select 1`);
    return Response.json({ status: "ok" });
  } catch (error) {
    logHealthFailure(error, () => getEnv().DATABASE_URL);
    return Response.json({ status: "unavailable" }, { status: 503 });
  }
}

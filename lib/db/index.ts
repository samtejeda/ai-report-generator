import { Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import { getEnv } from "@/lib/env";
import { attachPoolErrorHandler, logPoolConfig } from "./pool-errors";
import * as schema from "./schema";

// WebSocket pool on the POOLED connection string: supports the interactive
// transactions that report versioning and audit writes need. The unpooled string
// is for drizzle-kit only and is never imported here.
let pool: Pool | undefined;

function getPool(): Pool {
  if (!pool) {
    const url = getEnv().DATABASE_URL;
    pool = new Pool({ connectionString: url });
    logPoolConfig("app", url); // the SHAPE of the host (six words), so a typed-from-the-region host shows in the log
    attachPoolErrorHandler(pool, "app"); // an unhandled idle-client error would crash a long-lived container
  }
  return pool;
}

export function getDb() {
  return drizzle(getPool(), { schema });
}

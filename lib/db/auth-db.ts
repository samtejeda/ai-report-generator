import { Pool } from "@neondatabase/serverless";
import { drizzle } from "drizzle-orm/neon-serverless";
import { getAuthEnv } from "@/lib/env";
import { attachPoolErrorHandler, logPoolConfig } from "./pool-errors";
import * as schema from "./schema";

// The auth_runtime client: credentials, sessions, reset tokens, rate-limit counters and the
// identity columns of `users`. It has no privilege on clients, reports or audit_log
// (migration 0006). Only lib/auth may import this file (lint-enforced), and Better Auth is its
// only caller; feature code gets identity from requireSession() and data from tenantDb().
let pool: Pool | undefined;

function getAuthPool(): Pool {
  if (!pool) {
    const url = getAuthEnv().AUTH_DATABASE_URL;
    pool = new Pool({ connectionString: url });
    logPoolConfig("auth", url); // the SHAPE of the host (six words), never the host
    attachPoolErrorHandler(pool, "auth"); // an unhandled idle-client error would crash a long-lived container
  }
  return pool;
}

export function getAuthDb() {
  return drizzle(getAuthPool(), { schema });
}

export type AuthDb = ReturnType<typeof getAuthDb>;

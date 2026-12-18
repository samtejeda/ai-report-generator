// An idle client in a connection pool can fail while nobody is using it (Neon restarts or
// suspends the compute, the network drops, the server ends the session). The pool re-emits that
// as an "error" event on itself, and a Node EventEmitter with no "error" listener THROWS, which
// in a long-lived container takes the process down. On Vercel the function simply ended first,
// so this never mattered; on a container it can. The pool already discards the failed client,
// so the next query gets a fresh connection: the right response is to note it and carry on.
//
// What is logged is one fixed event: which pool, the error's class only if it is on a closed
// list, and a code only if it has a known harmless shape. Never the message, stack, `cause`,
// query text, parameters or connection string: any of those can hold a password, a host, or client
// data. The same rule covers the other two lines this file writes: `db_config` (once per pool, the
// SHAPE of the configured host as one of six words, never the host) and `health_db_unavailable`
// (at most one a minute per process, when /api/health cannot reach the database).

/** Postgres SQLSTATE: exactly five digits or capital letters (for example 57P01, 08006). */
const SQLSTATE = /^[0-9A-Z]{5}$/;
/** Network error codes Node reports for a dropped idle connection. A closed list, so nothing else gets through. */
const NETWORK_CODES: ReadonlySet<string> = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
/** Constructor names that may be logged, a closed list: anything else is reported as "other". */
const ERROR_CLASSES: ReadonlySet<string> = new Set(["DatabaseError", "ErrorEvent", "AggregateError", "TypeError", "DrizzleQueryError", "Error"]);

export type PoolName = "app" | "auth";

type ErrorSource = { on(event: "error", listener: (error: unknown) => void): unknown };

export function safePoolErrorCode(error: unknown): string {
  try {
    return readSafeCode(error);
  } catch {
    return "unknown"; // a throwing getter on a hostile object
  }
}

function readSafeCode(error: unknown): string {
  const read = (value: unknown): unknown =>
    typeof value === "object" && value !== null ? (value as { code?: unknown }).code : undefined;
  const code = read(error) ?? read((error as { cause?: unknown } | null)?.cause);
  if (typeof code === "string" && (SQLSTATE.test(code) || NETWORK_CODES.has(code))) return code;
  return "unknown";
}

/**
 * The class of the error that started it: the innermost object of the `cause` chain (drizzle wraps the driver's error, so
 * the outer one is always the wrapper), by constructor name, only if it is on the closed list. A server that answered and
 * refused (a wrong password or host: `DatabaseError`) and a connection that never got an answer (`ErrorEvent`) differ here.
 */
export function safeErrorClass(error: unknown): string {
  try {
    return readSafeClass(error);
  } catch {
    return "other"; // a throwing getter on a hostile object
  }
}

function readSafeClass(error: unknown): string {
  let cur: unknown = error;
  for (let i = 0; i < 5; i++) {
    const next = typeof cur === "object" && cur !== null ? (cur as { cause?: unknown }).cause : undefined;
    if (typeof next !== "object" || next === null) break;
    cur = next;
  }
  if (typeof cur !== "object" || cur === null) return "other";
  const name = (cur as { constructor?: { name?: unknown } }).constructor?.name;
  return typeof name === "string" && ERROR_CLASSES.has(name) ? name : "other";
}

/** Everything about a database failure that is safe to write to a log: a class from a closed list and a code from a closed shape. */
export function describeDbFailure(error: unknown): { errorClass: string; code: string } {
  return { errorClass: safeErrorClass(error), code: safePoolErrorCode(error) };
}

/** The six words `hostShape` may return: how the configured connection string is built, never the host itself. */
export type HostShape = "pooled_cluster" | "pooled_no_cluster" | "direct_cluster" | "direct_no_cluster" | "not_neon" | "invalid_url";

/**
 * Whether the configured host looks like what the setup guide asks for, as one of six words. A Neon pooled host has a
 * `-pooler` suffix on its first label and, on our project, a cluster segment (`c-8`) after it; a host typed from the region
 * has no cluster segment and answers 28P01 for every role, which the code alone cannot tell from a wrong password.
 * Informational only (not every Neon host necessarily has a cluster segment): nothing is ever refused because of it.
 */
export function hostShape(rawUrl: unknown): HostShape {
  try {
    if (typeof rawUrl !== "string" || rawUrl.trim() === "") return "invalid_url";
    const host = new URL(rawUrl).hostname.toLowerCase();
    if (!host) return "invalid_url";
    if (!host.endsWith(".neon.tech")) return "not_neon";
    const labels = host.split(".");
    const pooled = labels[0].endsWith("-pooler");
    const cluster = /^c-\d+$/.test(labels[1] ?? "");
    return `${pooled ? "pooled" : "direct"}_${cluster ? "cluster" : "no_cluster"}` as HostShape;
  } catch {
    return "invalid_url";
  }
}

/** Once per pool, right after it is created: which shape of host the app was configured with. Never throws, never logs the URL. */
export function logPoolConfig(name: PoolName, rawUrl: unknown): void {
  try {
    console.info(JSON.stringify({ event: "db_config", pool: name, hostShape: hostShape(rawUrl) }));
  } catch {
    // Logging must never break creating a pool.
  }
}

const HEALTH_LOG_INTERVAL_MS = 60_000;
let lastHealthLogAt = Number.NEGATIVE_INFINITY;

/**
 * /api/health could not reach the database: one fixed line, at most one a minute per process (a monitor polling a down
 * database cannot flood the log). `readUrl` is a function so a missing or invalid environment is caught here too.
 */
export function logHealthFailure(error: unknown, readUrl: () => unknown, now: number = Date.now()): void {
  try {
    if (now - lastHealthLogAt < HEALTH_LOG_INTERVAL_MS) return;
    lastHealthLogAt = now;
    let shape: HostShape = "invalid_url";
    try {
      shape = hostShape(readUrl());
    } catch {
      // A missing or invalid setting is reported as an invalid URL.
    }
    console.error(JSON.stringify({ event: "health_db_unavailable", ...describeDbFailure(error), hostShape: shape }));
  } catch {
    // Logging must never be the thing that throws out of a health check.
  }
}

/** Call once, right after creating a pool. `name` is a fixed literal, never taken from input. */
export function attachPoolErrorHandler(pool: ErrorSource, name: PoolName): void {
  pool.on("error", (error: unknown) => {
    try {
      console.error(JSON.stringify({ event: "db_pool_error", pool: name, ...describeDbFailure(error) }));
    } catch {
      // Logging must never be the thing that throws out of an event handler.
    }
  });
}

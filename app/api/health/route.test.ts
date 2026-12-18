import { afterEach, describe, expect, it, vi } from "vitest";

// /api/health on a database failure: the response is the same 503 body as always, and ONE fixed log line says what kind of
// failure it was (error class, a safe code, the shape of the configured host). Fake secrets only: if any of them reaches a
// log line, or the response, a test fails.
const SECRET_URL = "postgres://app_login:SECRETPW123@ep-fake-host-123-pooler.us-east-2.aws.neon.tech/neondb";
const SECRET_QUERY = "select 1 -- SECRET_QUERY_TEXT";
const FORBIDDEN = ["SECRETPW123", "app_login", "ep-fake-host", "neon.tech", "SECRET_QUERY_TEXT", "Failed query", "at Object", "stack", "Synthetic Client"];

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock("@/lib/db");
  vi.doUnmock("@/lib/env");
  vi.doUnmock("next/server");
});

async function load(execute: () => Promise<unknown>, url: () => string = () => SECRET_URL) {
  vi.resetModules(); // the once-a-minute limiter is module state
  vi.doMock("next/server", () => ({ connection: async () => undefined }));
  vi.doMock("@/lib/db", () => ({ getDb: () => ({ execute }) }));
  vi.doMock("@/lib/env", () => ({ getEnv: () => ({ DATABASE_URL: url() }) }));
  return import("./route");
}

class DrizzleQueryError extends Error {}
class DatabaseError extends Error {}
function refusedLogin() {
  const inner = Object.assign(new DatabaseError(`password authentication failed for user "app_login" at ${SECRET_URL}`), { code: "28P01", stack: "Error: x\n    at Object.<anonymous> (stack)" });
  return Object.assign(new DrizzleQueryError(`Failed query: ${SECRET_QUERY} params: Synthetic Client`), { cause: inner });
}

describe("GET /api/health", () => {
  it("answers 200 {status: ok} and logs nothing when the database answers", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { GET } = await load(async () => [{ "?column?": 1 }]);
    const res = await GET();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok" });
    expect(error).not.toHaveBeenCalled();
    expect(info).not.toHaveBeenCalled();
  });

  it("answers the same 503 {status: unavailable} as before when it cannot, and logs one fixed line that names the failure", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { GET } = await load(async () => {
      throw refusedLogin();
    });
    const res = await GET();
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ status: "unavailable" });
    for (const word of FORBIDDEN) expect(body, word).not.toContain(word);
    expect(error).toHaveBeenCalledTimes(1);
    const line = String(error.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ event: "health_db_unavailable", errorClass: "DatabaseError", code: "28P01", hostShape: "pooled_no_cluster" });
    for (const word of FORBIDDEN) expect(line, word).not.toContain(word);
    expect(error.mock.calls[0]).toHaveLength(1);
  });

  it("logs at most one line a minute: a monitor hammering a down database cannot flood the log", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { GET } = await load(async () => {
      throw refusedLogin();
    });
    for (let i = 0; i < 25; i++) expect((await GET()).status).toBe(503);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("still answers 503 and logs a fixed line when the settings themselves are broken", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { GET } = await load(async () => {
      throw new Error(`DATABASE_URL is invalid: ${SECRET_URL}`);
    }, () => {
      throw new Error(`DATABASE_URL is invalid: ${SECRET_URL}`);
    });
    const res = await GET();
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ status: "unavailable" });
    const line = String(error.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ event: "health_db_unavailable", errorClass: "Error", code: "unknown", hostShape: "invalid_url" });
    for (const word of FORBIDDEN) expect(line, word).not.toContain(word);
  });

  it("still answers 503 when the logger itself throws", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("stderr closed");
    });
    const { GET } = await load(async () => {
      throw refusedLogin();
    });
    expect((await GET()).status).toBe(503);
  });
});

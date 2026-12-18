import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachPoolErrorHandler, describeDbFailure, hostShape, logPoolConfig, safeErrorClass, safePoolErrorCode } from "./pool-errors";

// Fake secrets and fake client data only. If any of them reaches a log line the test fails.
const SECRET_URL = "postgres://app_login:SECRETPW123@ep-fake-host-123.example.neon.tech/neondb";
const SECRET_QUERY = "select * from clients where display_name = $1";
const FORBIDDEN = ["SECRETPW123", "app_login", "ep-fake-host", "neon.tech", "select", "clients", "display_name", "Synthetic Client", "at Object", "stack"];

function dbError(code: unknown) {
  const error = new Error(`connect failed ${SECRET_URL} while running: ${SECRET_QUERY} ["Synthetic Client"]`) as Error & Record<string, unknown>;
  error.code = code;
  error.cause = new Error(SECRET_URL);
  error.query = SECRET_QUERY;
  error.parameters = ["Synthetic Client"];
  error.stack = `Error: ${SECRET_URL}\n    at Object.<anonymous> (stack frame)`;
  return error;
}

afterEach(() => vi.restoreAllMocks());

describe("why the handler exists", () => {
  it("control: an EventEmitter with no 'error' listener throws, which is what crashes a long-lived process", () => {
    expect(() => new EventEmitter().emit("error", dbError("57P01"))).toThrow();
  });
});

describe("attachPoolErrorHandler", () => {
  it("survives an idle-client error and logs one fixed event with only the SQLSTATE", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = new EventEmitter();
    attachPoolErrorHandler(pool, "app");

    expect(() => pool.emit("error", dbError("57P01"))).not.toThrow();

    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ event: "db_pool_error", pool: "app", errorClass: "Error", code: "57P01" });
    for (const word of FORBIDDEN) expect(line, word).not.toContain(word);
    // Nothing else was written anywhere (no second argument, no console.log/warn with the error).
    expect(log.mock.calls[0]).toHaveLength(1);
  });

  it.each(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"])("logs the allow-listed network code %s", (code) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = new EventEmitter();
    attachPoolErrorHandler(pool, "auth");
    pool.emit("error", dbError(code));
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({ event: "db_pool_error", pool: "auth", errorClass: "Error", code });
  });

  it.each([
    ["a code outside the allow-list", "EACCES"],
    ["a code carrying a host", "getaddrinfo ENOTFOUND ep-fake-host-123.example.neon.tech"],
    ["a code carrying a secret", SECRET_URL],
    ["a lowercase five-character code", "abcde"],
    ["a six-character code", "57P011"],
    ["a number", 57014],
    ["no code", undefined],
  ])("logs 'unknown' for %s", (_label, code) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = new EventEmitter();
    attachPoolErrorHandler(pool, "app");
    expect(() => pool.emit("error", dbError(code))).not.toThrow();
    const line = String(log.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ event: "db_pool_error", pool: "app", errorClass: "Error", code: "unknown" });
    for (const word of FORBIDDEN) expect(line, word).not.toContain(word);
  });

  it("copes with things that are not Error objects, and with a logger that throws", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = new EventEmitter();
    attachPoolErrorHandler(pool, "app");
    for (const value of [undefined, null, "a string with " + SECRET_URL, 42, {}]) expect(() => pool.emit("error", value)).not.toThrow();
    expect(log).toHaveBeenCalledTimes(5);
    for (const call of log.mock.calls) expect(JSON.parse(String(call[0])).code).toBe("unknown");

    log.mockImplementation(() => {
      throw new Error("stderr closed");
    });
    expect(() => pool.emit("error", dbError("57P01"))).not.toThrow();
  });

  it("reads the code from a wrapped cause too", () => {
    expect(safePoolErrorCode({ cause: { code: "08006" } })).toBe("08006");
    expect(safePoolErrorCode({ code: "unknown-shape", cause: { code: "08006" } })).toBe("unknown");
  });
});

describe("both real pools get the handler when they are created", () => {
  class FakePool extends EventEmitter {
    constructor(public options: { connectionString: string }) {
      super();
    }
  }

  async function load() {
    vi.resetModules();
    vi.doMock("@neondatabase/serverless", () => ({ Pool: FakePool }));
    vi.doMock("drizzle-orm/neon-serverless", () => ({ drizzle: (pool: unknown) => ({ pool }) }));
    vi.doMock("@/lib/env", () => ({
      getEnv: () => ({ DATABASE_URL: "postgres://fake:fake@127.0.0.1:1/fake" }),
      getAuthEnv: () => ({ AUTH_DATABASE_URL: "postgres://fake:fake@127.0.0.1:1/fake" }),
    }));
    const app = await import("./index");
    const auth = await import("./auth-db");
    return { app, auth };
  }

  it("getDb() and getAuthDb() each return a pool with exactly one 'error' listener, created once", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { app, auth } = await load();
    const appPool = (app.getDb() as unknown as { pool: FakePool }).pool;
    const authPool = (auth.getAuthDb() as unknown as { pool: FakePool }).pool;
    expect(appPool.listenerCount("error")).toBe(1);
    expect(authPool.listenerCount("error")).toBe(1);
    // A second call reuses the pool and adds no second listener.
    expect((app.getDb() as unknown as { pool: FakePool }).pool).toBe(appPool);
    expect(appPool.listenerCount("error")).toBe(1);
    // One db_config line per pool, written when the pool is created (not on the second call), the shape and nothing else.
    expect(info.mock.calls.map((c) => JSON.parse(String(c[0])))).toEqual([
      { event: "db_config", pool: "app", hostShape: "not_neon" },
      { event: "db_config", pool: "auth", hostShape: "not_neon" },
    ]);
    for (const call of info.mock.calls) for (const word of ["fake", "127.0.0.1", "postgres"]) expect(String(call[0]), word).not.toContain(word);

    expect(() => appPool.emit("error", dbError("57P01"))).not.toThrow();
    expect(() => authPool.emit("error", dbError("ECONNRESET"))).not.toThrow();
    expect(log.mock.calls.map((c) => JSON.parse(String(c[0])))).toEqual([
      { event: "db_pool_error", pool: "app", errorClass: "Error", code: "57P01" },
      { event: "db_pool_error", pool: "auth", errorClass: "Error", code: "ECONNRESET" },
    ]);
  });
});

describe("safeErrorClass and describeDbFailure", () => {
  // The shapes the real driver produces (checked against @neondatabase/serverless and drizzle on 2026-12-18):
  // a refused login is drizzle's wrapper around a `DatabaseError` with code 28P01; a connection that never got an answer is
  // a wrapper around an `ErrorEvent` with no code at all.
  class DrizzleQueryError extends Error {}
  class DatabaseError extends Error {}
  class ErrorEvent extends Error {}
  const wrap = (inner: unknown) => Object.assign(new DrizzleQueryError(`Failed query: select 1 ${SECRET_URL}`), { cause: inner, query: SECRET_QUERY, params: ["Synthetic Client"] });

  it("reports the innermost class of the cause chain, so a refused login and a dead connection look different", () => {
    const refused = wrap(Object.assign(new DatabaseError(`password authentication failed for user "app_login" ${SECRET_URL}`), { code: "28P01" }));
    expect(describeDbFailure(refused)).toEqual({ errorClass: "DatabaseError", code: "28P01" });
    const dead = wrap(Object.assign(new ErrorEvent(SECRET_URL), { type: "error" }));
    expect(describeDbFailure(dead)).toEqual({ errorClass: "ErrorEvent", code: "unknown" });
    expect(describeDbFailure(new DrizzleQueryError("no cause"))).toEqual({ errorClass: "DrizzleQueryError", code: "unknown" });
  });
  it("only names a class from the closed list; everything else is 'other'", () => {
    class SecretNamedError extends Error {}
    for (const value of [new SecretNamedError(SECRET_URL), undefined, null, "a string " + SECRET_URL, 42, {}, [], Object.create(null)]) expect(safeErrorClass(value)).toBe("other");
    for (const name of ["TypeError", "AggregateError", "Error"]) expect(safeErrorClass(new (globalThis as unknown as Record<string, new (m: string) => Error>)[name]("x"))).toBe(name);
  });
  it("a hostile cause chain cannot hang it or leak anything (cycles, depth, throwing getters)", () => {
    const loop: { cause?: unknown } = {};
    loop.cause = loop;
    expect(() => safeErrorClass(loop)).not.toThrow();
    const deep = Array.from({ length: 50 }).reduce<unknown>((inner) => ({ cause: inner }), new DatabaseError("x"));
    expect(safeErrorClass(deep)).toBe("other");
    const trap = { get cause(): unknown { throw new Error(SECRET_URL); } };
    expect(safeErrorClass(trap)).toBe("other");
    expect(safePoolErrorCode(trap)).toBe("unknown");
    expect(describeDbFailure(trap)).toEqual({ errorClass: "other", code: "unknown" });
  });
  it("the pool handler still logs its fixed line for a throwing getter", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const pool = new EventEmitter();
    attachPoolErrorHandler(pool, "app");
    const trap = { get cause(): unknown { throw new Error(SECRET_URL); } };
    expect(() => pool.emit("error", trap)).not.toThrow();
    expect(log.mock.calls.map((c) => JSON.parse(String(c[0])))).toEqual([{ event: "db_pool_error", pool: "app", errorClass: "other", code: "unknown" }]);
    for (const call of log.mock.calls) expect(String(call[0])).not.toContain("SECRETPW123");
  });
});

describe("hostShape", () => {
  const cases: [string, string, string][] = [
    ["a pooled host with a cluster segment", "postgresql://u:SECRETPW123@ep-demo-name-pooler.c-8.us-east-2.aws.neon.tech/neondb?sslmode=require", "pooled_cluster"],
    ["a pooled host typed from the region (no cluster segment)", "postgresql://u:SECRETPW123@ep-demo-name-pooler.us-east-2.aws.neon.tech/neondb", "pooled_no_cluster"],
    ["a direct host with a cluster segment", "postgresql://u:SECRETPW123@ep-demo-name.c-8.us-east-2.aws.neon.tech/neondb", "direct_cluster"],
    ["a direct host without one", "postgresql://u:SECRETPW123@ep-demo-name.us-east-2.aws.neon.tech/neondb", "direct_no_cluster"],
    ["upper case", "postgresql://u:SECRETPW123@EP-DEMO-POOLER.C-8.US-EAST-2.AWS.NEON.TECH/neondb", "pooled_cluster"],
    ["a local database", "postgres://u:SECRETPW123@127.0.0.1:5432/db", "not_neon"],
    ["another host that merely contains neon.tech", "postgres://u:SECRETPW123@neon.tech.evil.example/db", "not_neon"],
    ["a direct host whose NAME contains pooler (only a -pooler suffix means pooled)", "postgresql://u:SECRETPW123@ep-pooler-demo.c-8.us-east-2.aws.neon.tech/neondb", "direct_cluster"],
    ["a cluster-looking label that is not one", "postgresql://u:SECRETPW123@ep-demo-pooler.c-x.us-east-2.aws.neon.tech/db", "pooled_no_cluster"],
  ];
  it.each(cases)("%s", (_label, url, shape) => {
    expect(hostShape(url)).toBe(shape);
  });
  it.each([["undefined", undefined], ["null", null], ["a number", 7], ["an empty string", ""], ["blanks", "   "], ["not a URL, with a secret in it", "SECRETPW123 not a url"], ["no host", "postgres:///db"], ["an object", {}]])("%s is invalid_url and never throws", (_l, value) => {
    expect(hostShape(value)).toBe("invalid_url");
  });
  it("returns only the six words, whatever goes in", () => {
    const six = new Set(["pooled_cluster", "pooled_no_cluster", "direct_cluster", "direct_no_cluster", "not_neon", "invalid_url"]);
    for (const [, url] of cases) expect(six.has(hostShape(url))).toBe(true);
    for (const junk of ["x", "://", "postgres://@", "postgres://u:p@/", "postgres://u:p@[::1]/db", "a".repeat(5000)]) expect(six.has(hostShape(junk)), junk.slice(0, 20)).toBe(true);
  });
});

describe("logPoolConfig", () => {
  it("writes one db_config line with the shape, and never the host, user, password or URL", () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    logPoolConfig("app", "postgresql://app_login:SECRETPW123@ep-fake-host-123-pooler.us-east-2.aws.neon.tech/neondb");
    expect(info).toHaveBeenCalledTimes(1);
    const line = String(info.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ event: "db_config", pool: "app", hostShape: "pooled_no_cluster" });
    for (const word of FORBIDDEN) expect(line, word).not.toContain(word);
  });
  it("never throws, even when the logger does", () => {
    vi.spyOn(console, "info").mockImplementation(() => {
      throw new Error("stdout closed");
    });
    expect(() => logPoolConfig("auth", "postgres://x")).not.toThrow();
  });
});

describe("logHealthFailure", () => {
  // The limiter is module state, so every test loads a fresh copy of the module.
  async function fresh() {
    vi.resetModules();
    return (await import("./pool-errors")).logHealthFailure;
  }
  const URL_OK = "postgresql://app_login:SECRETPW123@ep-fake-host-123-pooler.c-8.us-east-2.aws.neon.tech/neondb";

  it("writes one fixed line: event, class, code, host shape; nothing from the message, cause, query or URL", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logHealth = await fresh();
    const error = Object.assign(new Error(`Failed query: ${SECRET_QUERY} ${SECRET_URL}`), { cause: Object.assign(new Error(SECRET_URL), { code: "28P01" }), params: ["Synthetic Client"] });
    logHealth(error, () => URL_OK, 1_000_000);
    expect(log).toHaveBeenCalledTimes(1);
    const line = String(log.mock.calls[0][0]);
    expect(JSON.parse(line)).toEqual({ event: "health_db_unavailable", errorClass: "Error", code: "28P01", hostShape: "pooled_cluster" });
    for (const word of FORBIDDEN) expect(line, word).not.toContain(word);
    expect(log.mock.calls[0]).toHaveLength(1);
  });
  it("writes at most one line a minute per process, then again after a minute", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logHealth = await fresh();
    const t0 = 5_000_000;
    logHealth(new Error("x"), () => URL_OK, t0);
    logHealth(new Error("x"), () => URL_OK, t0 + 1);
    logHealth(new Error("x"), () => URL_OK, t0 + 59_999);
    expect(log).toHaveBeenCalledTimes(1);
    logHealth(new Error("x"), () => URL_OK, t0 + 60_000);
    expect(log).toHaveBeenCalledTimes(2);
    logHealth(new Error("x"), () => URL_OK, t0 + 60_001);
    expect(log).toHaveBeenCalledTimes(2);
  });
  it("reports invalid_url when the setting is missing or reading it throws, and still logs", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logHealth = await fresh();
    logHealth(new Error("x"), () => {
      throw new Error("DATABASE_URL is invalid " + SECRET_URL);
    }, 10_000_000);
    expect(JSON.parse(String(log.mock.calls[0][0])).hostShape).toBe("invalid_url");
    expect(String(log.mock.calls[0][0])).not.toContain("SECRETPW123");
  });
  it("never throws, whatever it is given, and not when the logger throws", async () => {
    const logHealth = await fresh();
    vi.spyOn(console, "error").mockImplementation(() => {
      throw new Error("stderr closed");
    });
    for (const [i, value] of [undefined, null, "s " + SECRET_URL, 42, {}, { get cause(): unknown { throw new Error(SECRET_URL); } }].entries()) {
      expect(() => logHealth(value, () => URL_OK, 20_000_000 + i * 100_000)).not.toThrow();
    }
  });
});

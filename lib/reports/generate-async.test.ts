import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionContext } from "@/lib/auth/session";

// The async generate route's handler (lib/reports/generate-async.ts), GENERATION_ASYNC=on, without a database or a
// server: the data layer, the runner and Next's `after()` are replaced and every call is recorded. Behavior against the
// real database and the real roles is in lib/auth/generation-async.integration.test.ts; the real server run is
// scripts/ci/smoke.mjs plus the PR description.

const h = vi.hoisted(() => ({
  env: { INFERENCE_MODE: "stub" as "stub" | "real" },
  enqueue: vi.fn(),
  failJob: vi.fn(),
  run: vi.fn(),
  afterCallbacks: [] as (() => unknown)[],
  afterThrows: false,
}));
vi.mock("@/lib/env", () => ({ getEnv: () => h.env }));
vi.mock("@/lib/db/generation-jobs", () => ({ enqueueGeneration: h.enqueue, failJob: h.failJob }));
vi.mock("@/lib/reports/generation-runner", () => ({ runGenerationJob: h.run }));
vi.mock("next/server", () => ({
  after: (fn: () => unknown) => {
    if (h.afterThrows) throw new Error("after() was called outside a request scope");
    h.afterCallbacks.push(fn);
  },
}));

import { enqueueGenerationRoute } from "./generate-async";
import { GENERATION_POLL_AFTER_SECONDS, GENERATION_POLLS_PER_MINUTE } from "./generation-limits";

const session: SessionContext = { userId: "11111111-1111-4111-8111-111111111111", organizationId: "22222222-2222-4222-8222-222222222222", role: "owner", signedInAt: new Date() };
const ids = { reportId: "33333333-3333-4333-8333-333333333333", sectionId: "44444444-4444-4444-8444-444444444444" };
const JOB_ID = "55555555-5555-4555-8555-555555555555";
const post = (body?: string) => enqueueGenerationRoute(new Request("http://localhost/x", { method: "POST", body }), session, ids);

beforeEach(() => {
  h.env.INFERENCE_MODE = "stub";
  h.enqueue.mockReset().mockResolvedValue({ ok: true, jobId: JOB_ID, fromStatus: "draft" });
  h.failJob.mockReset().mockResolvedValue({ ok: true });
  h.run.mockReset().mockResolvedValue({ ran: true, status: "succeeded", resultCode: "generated" });
  h.afterCallbacks.length = 0;
  h.afterThrows = false;
});

describe("the 202", () => {
  it("answers 202 with the closed shape and nothing else, and schedules the run after the response", async () => {
    const res = await post();
    expect(res.status).toBe(202);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({ data: { status: "queued", pollAfterSeconds: GENERATION_POLL_AFTER_SECONDS } });
    expect(h.afterCallbacks).toHaveLength(1);
    expect(h.run).not.toHaveBeenCalled(); // not run inline: only after the response
    await h.afterCallbacks[0]();
    expect(h.run).toHaveBeenCalledExactlyOnceWith(JOB_ID, session.organizationId);
  });

  it("the answer holds no job id, practice id, report id or person id", async () => {
    const text = await (await post()).text();
    for (const needle of [JOB_ID, session.organizationId, session.userId, ids.reportId, ids.sectionId]) expect(text).not.toContain(needle);
  });

  it("enqueues with the body's fields, the mode of the server, and no notes", async () => {
    await post(JSON.stringify({ baseVersion: 3, replaceEdited: true }));
    expect(h.enqueue).toHaveBeenCalledExactlyOnceWith(session, { ...ids, baseVersion: 3, replaceEdited: true, confirm: false, mode: "stub" });
    h.enqueue.mockClear();
    h.env.INFERENCE_MODE = "real";
    await post(JSON.stringify({ confirm: true }));
    expect(h.enqueue).toHaveBeenCalledExactlyOnceWith(session, { ...ids, baseVersion: 0, replaceEdited: false, confirm: true, mode: "real" });
  });

  it("an empty body is the defaults, in both modes", async () => {
    for (const mode of ["stub", "real"] as const) {
      h.env.INFERENCE_MODE = mode;
      expect((await post()).status).toBe(202);
      expect((await post("{}")).status).toBe(202);
    }
  });

  it("a run that throws is swallowed with one fixed log line", async () => {
    h.run.mockRejectedValue(new Error("secret detail 8841"));
    const out = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await post();
    await expect(h.afterCallbacks[0]()).resolves.toBeUndefined();
    expect(out.mock.calls.map((c) => String(c[0]))).toEqual([JSON.stringify({ event: "generation_run_failed", code: "after_threw" })]);
    out.mockRestore();
  });

  it("when the work cannot be scheduled the job is ended as failed/internal and the answer is a 500", async () => {
    h.afterThrows = true;
    const res = await post();
    expect(res.status).toBe(500);
    expect(h.failJob).toHaveBeenCalledExactlyOnceWith({ organizationId: session.organizationId }, JOB_ID, "internal");
    expect(h.run).not.toHaveBeenCalled();
  });
});

describe("the body", () => {
  it.each([
    ["notes in the body (stored notes only)", JSON.stringify({ notes: "synthetic" })],
    ["notes with real mode's own fields", JSON.stringify({ notes: "synthetic", confirm: true })],
    ["an unknown key", JSON.stringify({ other: 1 })],
    ["a negative baseVersion", JSON.stringify({ baseVersion: -1 })],
    ["a non-boolean replaceEdited", JSON.stringify({ replaceEdited: "yes" })],
    ["junk", "{not json"],
    ["an array", "[]"],
    ["a body over the cap", JSON.stringify({ baseVersion: 1, pad: "x".repeat(400) })],
  ])("%s is a 400 validation_failed and nothing is queued", async (_what, body) => {
    for (const mode of ["stub", "real"] as const) {
      h.env.INFERENCE_MODE = mode;
      const res = await post(body);
      expect(res.status, mode).toBe(400);
      expect((await res.json()).error.code).toBe("validation_failed");
    }
    expect(h.enqueue).not.toHaveBeenCalled();
    expect(h.afterCallbacks).toHaveLength(0);
  });

  it("confirm is real mode's field: the stub refuses it, as the sync stub route does", async () => {
    expect((await post(JSON.stringify({ confirm: true }))).status).toBe(400);
    h.env.INFERENCE_MODE = "real";
    expect((await post(JSON.stringify({ confirm: true }))).status).toBe(202);
  });
});

describe("what enqueue's refusals become", () => {
  const cases: [string, unknown, number, string | null][] = [
    ["not found", { ok: false, reason: "not_found" }, 404, "not_found"],
    ["not generatable (finalized, busy, moved on, a second active job)", { ok: false, reason: "not_generatable" }, 409, "conflict"],
    ["not configured", { ok: false, reason: "not_configured" }, 409, "inference_not_configured"],
    ["no stored notes", { ok: false, reason: "notes_missing" }, 400, "validation_failed"],
    ["rate limited", { ok: false, reason: "rate_limited", retryAfterSeconds: 77 }, 429, "rate_limited"],
    ["busy", { ok: false, reason: "busy", retryAfterSeconds: 30 }, 429, "rate_limited"],
  ];
  it.each(cases)("%s", async (_what, result, status, code) => {
    h.enqueue.mockResolvedValue(result);
    const res = await post();
    expect(res.status).toBe(status);
    expect((await res.json()).error.code).toBe(code);
    if (status === 429) expect(res.headers.get("retry-after")).toBe(String((result as { retryAfterSeconds: number }).retryAfterSeconds));
    expect(h.afterCallbacks).toHaveLength(0);
  });

  it("a person's own edit is the sync route's 200 question, with nothing queued", async () => {
    h.enqueue.mockResolvedValue({ ok: false, reason: "edited_text" });
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { outcome: "needs_confirmation", reason: "edited_text", reportStatus: "generated" } });
    expect(h.afterCallbacks).toHaveLength(0);
  });

  it("an unexpected throw from the data layer is not caught here (the guard turns it into the fixed 500)", async () => {
    h.enqueue.mockRejectedValue(new Error("db down"));
    await expect(post()).rejects.toThrow("db down");
  });
});

// ---------------------------------------------------------------------------------------------
const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
const GEN_ROUTE = "app/api/reports/[id]/sections/[sectionId]/generate/route.ts";
const POLL_ROUTE = "app/api/reports/[id]/generation/route.ts";
const POLL_DATA = "lib/db/generation-status.ts";

describe("the poll endpoint's limit and its numbers", () => {
  it("is 60 per person per minute and a 2 second first wait, in constants, and API.md says the same", () => {
    expect(GENERATION_POLLS_PER_MINUTE).toBe(60);
    expect(GENERATION_POLL_AFTER_SECONDS).toBe(2);
    const api = readFileSync("API.md", "utf8");
    expect(api).toContain(`${GENERATION_POLLS_PER_MINUTE} per person per minute`);
    expect(api).toContain(`"pollAfterSeconds":${GENERATION_POLL_AFTER_SECONDS}`);
  });

  it("the route and data module take the number from the constant only", () => {
    for (const file of [POLL_ROUTE, POLL_DATA]) expect(code(readFileSync(file, "utf8")), file).not.toMatch(/\b60\b/);
  });
});

describe("no audit row on a poll, by decision", () => {
  it.each([POLL_ROUTE, POLL_DATA])("%s neither imports lib/audit nor calls audit() nor writes audit_log", (file) => {
    const src = code(readFileSync(file, "utf8"));
    expect(src).not.toMatch(/lib\/audit/);
    expect(src).not.toMatch(/\baudit\s*\(/);
    expect(src).not.toMatch(/auditLog/);
  });

  it("the status read it calls (readLatestGenerationJob) writes nothing: no insert, update or audit in its body", () => {
    const src = code(readFileSync("lib/db/generation-jobs.ts", "utf8"));
    const body = src.slice(src.indexOf("export async function readLatestGenerationJob"));
    expect(body).not.toMatch(/\.(insert|update|lock|countRead)\(/);
    expect(body).not.toMatch(/auditLog|buildAuditRow|\baudit\(/);
  });
});

describe("the routes", () => {
  it("the poll route names all three roles, literally, and is a GET only", () => {
    const src = readFileSync(POLL_ROUTE, "utf8");
    expect(src).toMatch(/export const GET = guardedRoute/);
    expect(/export const (POST|PUT|PATCH|DELETE)\b/.test(src)).toBe(false);
    expect(JSON.parse(/roles:\s*(\[[^\]]*\])/.exec(src)![1])).toEqual(["owner", "associate", "admin"]);
    expect(src).not.toMatch(/\[[^\]]*jobId|params\.job|jobs\//); // no job id in the URL
  });

  it("the generate route keeps its literal maxDuration and sends the flag to the async handler first", () => {
    const src = readFileSync(GEN_ROUTE, "utf8");
    expect(src).toMatch(/export const maxDuration = 300;/);
    expect(src.indexOf('getEnv().GENERATION_ASYNC === "on"')).toBeGreaterThan(0);
    expect(src.indexOf('getEnv().GENERATION_ASYNC === "on"')).toBeLessThan(src.indexOf('getEnv().INFERENCE_MODE === "real"'));
    expect(/roles:\s*\["owner", "associate"\]/.test(src)).toBe(true);
  });

  it("the async handler and the poll data module never mention an endpoint, a config key or a model", () => {
    for (const file of ["lib/reports/generate-async.ts", POLL_DATA, POLL_ROUTE]) {
      expect(code(readFileSync(file, "utf8")), file).not.toMatch(/inferenceEndpoint|configKey|config_key|modelConfig|ts\.net/);
    }
  });
});

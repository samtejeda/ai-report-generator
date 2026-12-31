import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { JOB_FAILURE_CODES } from "@/lib/db/schema";
import { JOB_HEARTBEAT_INTERVAL_MS, GENERATION_LEASE_SECONDS } from "./generation-limits";
import { runGenerationJob } from "./generation-runner";

// The data layer's claim is replaced by one that fails, so no test here depends on the environment's database setting.
vi.mock("@/lib/db/generation-jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/generation-jobs")>()),
  claimJob: vi.fn().mockRejectedValue(new Error("the database is down")),
}));

// No database needed: the guards that run before any statement, and what the source may and may not touch.
// The behaviour (claim, access, config, the three passes, failures, tenancy) is proved against a real database in
// lib/auth/generation-runner.integration.test.ts. Synthetic ids only.

const ID = "11111111-1111-4111-8111-111111111111";
const source = readFileSync("lib/reports/generation-runner.ts", "utf8");
const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("runGenerationJob guards", () => {
  it("answers not_found for ids that are not UUIDs, without a statement and without throwing", async () => {
    expect(await runGenerationJob("nope", ID)).toEqual({ ran: false, reason: "not_found" });
    expect(await runGenerationJob(ID, "x'; drop table jobs;--")).toEqual({ ran: false, reason: "not_found" });
    expect(await runGenerationJob("", "")).toEqual({ ran: false, reason: "not_found" });
  });

  it("never throws out when the database cannot be reached: it says so with a closed code and logs one fixed event", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      // The claim cannot even start. The caller still gets an answer, not an exception, and the log holds no error text.
      const outcome = await runGenerationJob(ID, ID);
      expect(outcome).toEqual({ ran: false, reason: "error" });
      expect(log.mock.calls.map((c) => String(c[0]))).toEqual([JSON.stringify({ event: "generation_run_failed", code: "claim_failed" })]);
    } finally {
      log.mockRestore();
    }
  });
});

describe("the runner's rules, read from its source", () => {
  it("reaches no model, address, environment or cloud service of its own: only the shared bodies do", () => {
    expect(code).not.toMatch(/\bfetch\s*\(/);
    expect(code).not.toMatch(/process\.env|getEnv/);
    expect(code).not.toMatch(/@\/lib\/ai\b/);
    expect(code).not.toMatch(/\brunPipeline\b|\brunInference\b/);
    expect(code).not.toMatch(/https?:\/\//);
    expect(code).not.toMatch(/openai|anthropic|bedrock|vertex/i);
  });

  it("logs only fixed event names with a code (no ids, no text)", () => {
    const logs = [...code.matchAll(/console\.\w+\(([^;]*)\);/g)].map((m) => m[1]);
    expect(logs).toEqual(["JSON.stringify({ event, code })"]);
    const events = [...code.matchAll(/logRun\("([a-z_]+)"/g)].map((m) => m[1]);
    expect(events.length).toBeGreaterThan(0);
    for (const e of new Set(events)) expect(["generation_run_failed", "generation_job_not_ended"]).toContain(e);
  });

  it("never retries at job level and never reads a notes body, a request or an endpoint from its input", () => {
    expect(code).not.toMatch(/\bretry\b|attempt\s*</i);
    expect(code).not.toMatch(/\brequest\.(text|json)\b|\bheaders\b|\bendpoint\b/);
  });

  it("writes audit rows only for the closing outcomes, as the requester, with no request id (the started row is the enqueue's)", () => {
    expect(code).not.toContain("report.generation_started");
    expect(code).toContain("requestId: null");
    expect(code).toContain("actorUserId: job.requestedByUserId");
    expect(code).toContain("job_id: job.id");
  });
});

describe("numbers", () => {
  it("the heartbeat is well inside the lease, so a live run is never taken for an abandoned one", () => {
    expect(JOB_HEARTBEAT_INTERVAL_MS).toBeLessThanOrEqual(30_000);
    expect(JOB_HEARTBEAT_INTERVAL_MS * 4).toBeLessThan(GENERATION_LEASE_SECONDS * 1000);
  });

  it("every code the runner ends a job with is in the closed failure list", () => {
    const used = [...code.matchAll(/"(config_changed|access_ended|stale|internal|invalid_config)"/g)].map((m) => m[1]);
    expect(used.length).toBeGreaterThan(0);
    for (const c of new Set(used)) expect(JOB_FAILURE_CODES as readonly string[]).toContain(c);
  });
});

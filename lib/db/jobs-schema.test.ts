import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { getTableConfig } from "drizzle-orm/pg-core";
import { AUDIT_GENERATION_FAILURES, AUDIT_MISSING_FIELDS, AUDIT_SECTION_FLAGS } from "@/lib/audit";
import type { GenerationFailure } from "@/lib/reports/generation";
import * as schema from "./schema";
import { DERIVED_DELETABLE_TABLES, UPDATABLE_TABLES } from "./tenant";

// No database needed: these inspect the Drizzle definition and the committed migration 0021
// (async generation, slice 2; docs/ASYNC-GENERATION.md). The behaviour itself (RLS, the trigger, the
// grants, the CHECKs, the unique index, purge) is proved against a real database in
// lib/db/integration.test.ts, "async generation jobs (migration 0021)".

const cfg = getTableConfig(schema.jobs);
const sql = readFileSync("drizzle/0021_jobs_async_generation.sql", "utf8");

/** The quoted names inside `<column> in (...)` or `array[...]` of one named CHECK in the migration, in order. */
function checkList(name: string, column: string): string[] {
  const line = sql.split("\n").find((l) => l.includes(`ADD CONSTRAINT "${name}"`));
  expect(line, name).toBeDefined();
  const after = line!.slice(line!.indexOf(`"jobs"."${column}"`, line!.indexOf("CHECK")));
  const open = after.search(/ in \(|array\[/);
  const rest = after.slice(open);
  const close = rest.search(/\)|\]/);
  return [...rest.slice(0, close).matchAll(/'([a-z_]+)'/g)].map((m) => m[1]);
}

// Compile-time, both directions: every GenerationFailure the code can produce is a failure code the database
// accepts (this stops compiling if someone adds a failure to the code without a migration), and every code the
// database accepts is a GenerationFailure (the three job-only codes joined it in slice 4).
type Assert<T extends true> = T;
type _EveryFailureIsAllowed = Assert<GenerationFailure extends (typeof schema.JOB_FAILURE_CODES)[number] ? true : false>;
type _EveryJobCodeIsAFailure = Assert<(typeof schema.JOB_FAILURE_CODES)[number] extends GenerationFailure ? true : false>;
const _typecheckOnly: _EveryFailureIsAllowed & _EveryJobCodeIsAFailure = true;

describe("closed lists on jobs mirror the code (migration 0021)", () => {
  it("failure codes are the GenerationFailure / AUDIT_GENERATION_FAILURES list, which ends with config_changed, access_ended and interrupted", () => {
    expect(_typecheckOnly).toBe(true);
    expect([...schema.JOB_FAILURE_CODES]).toEqual([...AUDIT_GENERATION_FAILURES]);
    // The original eight keep their order; the three job-only codes follow (the order the migration's CHECK has).
    expect([...AUDIT_GENERATION_FAILURES].slice(-3)).toEqual(["config_changed", "access_ended", "interrupted"]);
    expect([...AUDIT_GENERATION_FAILURES].slice(0, 8)).toEqual(["unreachable", "timeout", "bad_response", "invalid_output", "invalid_config", "not_implemented", "stale", "internal"]);
  });

  it("missing and flags are the audit lists (which a test already ties to the pipeline's own lists)", () => {
    expect([...schema.JOB_MISSING_FIELDS]).toEqual([...AUDIT_MISSING_FIELDS]);
    expect([...schema.JOB_FLAGS]).toEqual([...AUDIT_SECTION_FLAGS]);
  });

  it("modes and result codes are the closed sets of the design", () => {
    expect([...schema.JOB_MODES]).toEqual(["stub", "real"]);
    expect([...schema.JOB_RESULT_CODES]).toEqual(["generated", "needs_confirmation_thin", "needs_confirmation_edited", "failed"]);
    expect([...schema.JOB_STATUSES]).toEqual(["queued", "running", "succeeded", "failed"]);
  });

  it("every SQL list in migration 0021 equals its TypeScript list, in the same order", () => {
    expect(checkList("jobs_failure_code_valid", "failure_code")).toEqual([...schema.JOB_FAILURE_CODES]);
    expect(checkList("jobs_result_code_valid", "result_code")).toEqual([...schema.JOB_RESULT_CODES]);
    expect(checkList("jobs_mode_valid", "mode")).toEqual([...schema.JOB_MODES]);
    expect(checkList("jobs_missing_valid", "missing")).toEqual([...schema.JOB_MISSING_FIELDS]);
    expect(checkList("jobs_flags_valid", "flags")).toEqual([...schema.JOB_FLAGS]);
  });

  it("the column enums carry the same lists", () => {
    const col = (n: string) => cfg.columns.find((c) => c.name === n)!;
    expect(col("failure_code").enumValues).toEqual([...schema.JOB_FAILURE_CODES]);
    expect(col("result_code").enumValues).toEqual([...schema.JOB_RESULT_CODES]);
    expect(col("mode").enumValues).toEqual([...schema.JOB_MODES]);
  });

  it("the Drizzle schema declares every CHECK the migration adds", () => {
    const declared = cfg.checks.map((c) => c.name).sort();
    const migrated = [...sql.matchAll(/ALTER TABLE "jobs" ADD CONSTRAINT "(jobs_[a-z_]+_(?:valid|range|shape|text|present))" CHECK/g)].map((m) => m[1]);
    for (const name of migrated) expect(declared, name).toContain(name);
    expect(declared).toEqual(
      expect.arrayContaining([
        "jobs_status_valid", "jobs_attempts_nonneg", "jobs_mode_valid", "jobs_result_code_valid", "jobs_failure_code_valid",
        "jobs_base_version_range", "jobs_config_key_shape", "jobs_missing_valid", "jobs_flags_valid",
        "jobs_generate_no_free_text", "jobs_generate_request_present", "jobs_generate_result_shape",
      ]),
    );
    expect(migrated).toHaveLength(10);
  });
});

describe("jobs table shape (migration 0021)", () => {
  it("every new column is nullable, so a bare generic job row and the previous deploy keep working", () => {
    const added = ["section_id", "base_version", "replace_edited", "confirm", "requested_by_user_id", "mode", "config_key", "heartbeat_at", "result_code", "failure_code", "result_version_id", "missing", "sensitive", "flags"];
    for (const name of added) {
      const col = cfg.columns.find((c) => c.name === name);
      expect(col, name).toBeDefined();
      expect(col!.notNull, name).toBe(false);
      expect(sql, name).toContain(`ADD COLUMN "${name}" `);
    }
    expect(sql).not.toMatch(/ADD COLUMN [^;]*NOT NULL/);
  });

  it("the requester is a composite FK inside the practice, with a covering index", () => {
    expect(sql).toMatch(/FOREIGN KEY \("organization_id","requested_by_user_id"\) REFERENCES "public"\."users"\("organization_id","id"\) ON DELETE restrict/);
    expect(cfg.indexes.map((i) => i.config.name)).toContain("jobs_org_requested_by_idx");
  });

  it("one active generation per report: a unique partial index on (organization_id, resource_id)", () => {
    expect(sql).toMatch(
      /CREATE UNIQUE INDEX "jobs_one_active_generation_uq" ON "jobs" USING btree \("organization_id","resource_id"\) WHERE "jobs"\."type" = 'generate_section' and "jobs"\."status" in \('queued', 'running'\)/,
    );
    const idx = cfg.indexes.find((i) => i.config.name === "jobs_one_active_generation_uq")!;
    expect(idx.config.unique).toBe(true);
  });

  it("no free text can enter a generation job: payload must be {} and last_error null", () => {
    expect(sql).toContain(`"jobs"."payload" = '{}'::jsonb and "jobs"."last_error" is null`);
  });

  it("the migration drops, truncates and deletes nothing", () => {
    expect(sql).not.toMatch(/DROP TABLE|DROP COLUMN|TRUNCATE|DELETE FROM|ALTER COLUMN/i);
    // The only DROP is the read_limit_counters CHECK swap.
    expect(sql.match(/DROP /g)).toHaveLength(1);
    expect(sql).toContain('DROP CONSTRAINT "read_limit_counters_key_valid"');
  });
});

describe("jobs grants and triggers (migration 0021)", () => {
  const grantColumns = /GRANT UPDATE \(([^)]*)\) ON jobs TO app_runtime/.exec(sql)?.[1].split(",").map((c) => c.trim()) ?? [];

  it("app_runtime loses DELETE and table-wide UPDATE, and gets UPDATE on the progress and result columns only", () => {
    expect(sql).toContain("REVOKE DELETE, UPDATE ON jobs FROM app_runtime");
    expect(grantColumns.sort()).toEqual(
      ["attempts", "failure_code", "flags", "heartbeat_at", "locked_at", "missing", "result_code", "result_version_id", "sensitive", "status", "updated_at"].sort(),
    );
    for (const never of ["organization_id", "id", "type", "resource_type", "resource_id", "requested_by_user_id", "section_id", "base_version", "replace_edited", "confirm", "mode", "config_key", "payload", "last_error", "run_at", "created_at"]) {
      expect(grantColumns, never).not.toContain(never);
    }
    const grants = sql.match(/GRANT [^;]*;/g) ?? [];
    expect(grants).toHaveLength(1);
    expect(grants.join("\n")).not.toMatch(/DELETE/);
  });

  it("the order is revoke, then grant (a table-level revoke would also strip column grants made before it)", () => {
    expect(sql.indexOf("REVOKE DELETE, UPDATE ON jobs")).toBeLessThan(sql.indexOf("GRANT UPDATE ("));
  });

  it("the transition rule is queued -> running -> succeeded | failed (plus queued -> failed); a finished job is final", () => {
    const fn = /CREATE FUNCTION jobs_enforce_update\(\)[\s\S]*?\$\$;/.exec(sql)![0];
    expect(fn).toContain("OLD.status IN ('succeeded', 'failed')");
    for (const pair of ["('queued', 'running')", "('queued', 'failed')", "('running', 'succeeded')", "('running', 'failed')"]) expect(fn).toContain(pair);
    for (const col of ["type", "resource_type", "resource_id", "section_id", "base_version", "replace_edited", "confirm", "requested_by_user_id", "mode", "config_key"]) {
      expect(fn, col).toContain(`NEW.${col} IS DISTINCT FROM OLD.${col}`);
    }
    expect(sql).toContain("CREATE TRIGGER jobs_enforce_update BEFORE UPDATE ON jobs");
    expect(sql).toContain("CREATE TRIGGER jobs_enforce_insert BEFORE INSERT ON jobs");
  });
});

describe("jobs in the tenantDb registries", () => {
  it("jobs stays updatable (column grants decide which columns) but is no longer app-deletable", () => {
    expect((UPDATABLE_TABLES as readonly unknown[]).includes(schema.jobs)).toBe(true);
    expect((DERIVED_DELETABLE_TABLES as readonly unknown[]).includes(schema.jobs)).toBe(false);
  });
});

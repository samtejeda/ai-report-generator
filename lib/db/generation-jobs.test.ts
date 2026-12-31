import { describe, expect, it } from "vitest";
import type { SessionContext } from "@/lib/auth/session";
import { claimJob, enqueueGeneration, failJob, finishJob, heartbeatJob, isActiveJobConflict, readLatestGenerationJob, type JobFailureCode } from "./generation-jobs";

// No database needed: the guards that run before any statement is built. The behaviour against a real
// database (the transaction, the lock, RLS, the limits, the races) is in
// lib/auth/generation-jobs.integration.test.ts. Synthetic ids only.

const ID = "11111111-1111-4111-8111-111111111111";
const session = (role: SessionContext["role"]): SessionContext => ({ userId: ID, organizationId: ID, role, signedInAt: new Date() });
const target = { reportId: ID, sectionId: ID, baseVersion: 0, replaceEdited: false, confirm: false, mode: "real" as const };

describe("isActiveJobConflict", () => {
  it("is the unique-violation code, found anywhere in the cause chain, and nothing else", () => {
    expect(isActiveJobConflict({ code: "23505" })).toBe(true);
    expect(isActiveJobConflict(new Error("wrapped", { cause: { code: "23505" } }))).toBe(true);
    expect(isActiveJobConflict({ code: "23503" })).toBe(false);
    expect(isActiveJobConflict(new Error("plain"))).toBe(false);
    expect(isActiveJobConflict(undefined)).toBe(false);
  });
});

describe("guards that run before the database", () => {
  it("enqueue is refused for an admin (reading and administering never start a generation), before anything else", async () => {
    await expect(enqueueGeneration(session("admin"), target)).rejects.toThrow("not allowed for this role");
  });

  it("enqueue refuses an unknown mode", async () => {
    await expect(enqueueGeneration(session("owner"), { ...target, mode: "cloud" as never })).rejects.toThrow("unknown generation mode");
  });

  it("enqueue answers not_found for ids that are not UUIDs, without a statement", async () => {
    expect(await enqueueGeneration(session("owner"), { ...target, reportId: "not-a-uuid" })).toEqual({ ok: false, reason: "not_found" });
    expect(await enqueueGeneration(session("owner"), { ...target, sectionId: "x'; drop table jobs;--" })).toEqual({ ok: false, reason: "not_found" });
  });

  it("claim, heartbeat, finish and fail treat a malformed job id as not found, without a statement", async () => {
    const ctx = { organizationId: ID };
    expect(await claimJob(ctx, "nope")).toEqual({ ok: false, reason: "not_found" });
    expect(await heartbeatJob(ctx, "nope")).toBe(false);
    expect(await finishJob(ctx, "nope", { resultCode: "needs_confirmation_edited" })).toEqual({ ok: false, reason: "not_running" });
    expect(await failJob(ctx, "nope", "internal")).toEqual({ ok: false, reason: "not_active" });
  });

  it("the status read answers not_found for a malformed report id", async () => {
    expect(await readLatestGenerationJob(session("owner"), "nope")).toEqual({ ok: false, reason: "not_found" });
  });
});

describe("closed inputs", () => {
  const ctx = { organizationId: ID };

  it("finishJob accepts only the closed shapes, and its error never echoes the input", async () => {
    const bad: unknown[] = [
      { resultCode: "failed" },
      { resultCode: "generated" }, // needs a version
      { resultCode: "generated", versionId: "not-a-uuid" },
      { resultCode: "generated", versionId: ID, extra: "free text" },
      { resultCode: "needs_confirmation_thin", missing: ["a note about a child"], sensitive: false },
      { resultCode: "needs_confirmation_thin", missing: ["quotes", "quotes"], sensitive: false },
      { resultCode: "needs_confirmation_thin", missing: [] },
      { resultCode: "needs_confirmation_edited", versionId: ID },
      { resultCode: "generated", versionId: ID, flags: ["made_up_flag"] },
    ];
    for (const input of bad) {
      const err = await finishJob(ctx, ID, input as never).catch((e: Error) => e);
      expect(err, JSON.stringify(input)).toBeInstanceOf(Error);
      expect((err as Error).message).toBe("invalid generation job result");
    }
  });

  it("failJob accepts only a code from the closed list", async () => {
    await expect(failJob(ctx, ID, "the model said something about a child" as JobFailureCode)).rejects.toThrow("unknown generation job failure code");
  });
});

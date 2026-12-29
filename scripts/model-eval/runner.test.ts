import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBannedTerms } from "./checks";
import { loadCases, type ModelEntry } from "./config";
import { buildResultsFile } from "./report";
import { runEval, type ConverseClient, type ConverseRequest, type ConverseResponse } from "./runner";

const DIR = import.meta.dirname;
const cases = loadCases(path.join(DIR, "fixtures"));
const bannedTerms = loadBannedTerms(path.join(DIR, "banned-terms.json"));
// Stand-in text for the tests only: obviously not a methodology.
const methodology = { role: "TEST STAND-IN ROLE TEXT", constraints: "TEST STAND-IN CONSTRAINT TEXT" };

const model = (label: string, over: Partial<ModelEntry> = {}): ModelEntry => ({ label, bedrockModelId: `test.${label}`, inputPerMTokUsd: 1, outputPerMTokUsd: 2, ...over });

const FILTER_A = JSON.stringify({ template: "psychoeducational-evaluation", sufficient: true, sensitive_content_detected: false, missing_fields: [] });
const FILTER_B = JSON.stringify({ template: "psychoeducational-evaluation", sufficient: false, sensitive_content_detected: false, missing_fields: ["test_scores", "family_context"] });
const EXTRACT_A = JSON.stringify({ observations: ["Stayed seated"], test_scores: [{ instrument: "Example Reading Test", name: "Basic Reading", value: "92" }], quotes: [], family_context: ["Likes to draw at home"] });
const EXTRACT_B = JSON.stringify({ observations: ["Talked quietly to self"], test_scores: [], quotes: [], family_context: [] });
const GENERATE_A = JSON.stringify({ content: "Client A stayed seated and scored 92.", flags: [] });
const GENERATE_B = JSON.stringify({ content: "Client B talked quietly to self. Scores: [Please provide]. Family: [Please provide]", flags: ["insufficient_input"] });

/** Answers by pass, recognised from the prompt's own task wording; records every request. */
function scripted(answers: Record<string, string>, over: Partial<ConverseResponse> = {}) {
  const requests: ConverseRequest[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const client: ConverseClient = {
    async converse(request) {
      requests.push(request);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight -= 1;
      const isB = request.prompt.includes("Client B") || request.prompt.includes("assessment_results");
      const pass = request.system.startsWith("Task: classification") ? "filter" : request.system.startsWith("Task: extraction") ? "extract" : "generate";
      return { text: answers[`${pass}${isB ? "B" : "A"}`], stopReason: "end_turn", inputTokens: 100, outputTokens: 50, ...over };
    },
  };
  return { client, requests, maxInFlight: () => maxInFlight };
}

const GOOD = { filterA: FILTER_A, filterB: FILTER_B, extractA: EXTRACT_A, extractB: EXTRACT_B, generateA: GENERATE_A, generateB: GENERATE_B };

const base = { cases, methodology, methodologySha256: "abc", region: "us-east-2", budgetUsd: 5, timeoutMs: 1000, bannedTerms };

beforeEach(() => {
  // The suite must never reach a network.
  vi.stubGlobal("fetch", () => {
    throw new Error("network call in a unit test");
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("runEval", () => {
  it("runs filter, extract, generate for each case, one call at a time, and scores them", async () => {
    const s = scripted(GOOD);
    const r = await runEval({ ...base, client: s.client, models: [model("m1")] });
    expect(s.requests).toHaveLength(6);
    expect(s.maxInFlight()).toBe(1);
    const m = r.models[0];
    expect(m.status).toBe("ok");
    expect(m.cases.map((c) => c.passes.map((p) => p.pass))).toEqual([
      ["filter", "extract", "generate"],
      ["filter", "extract", "generate"],
    ]);
    expect(m.cases.flatMap((c) => c.passes).every((p) => p.schemaValid && p.strictJson)).toBe(true);
    expect(m.cases[0].gaps).toEqual([]);
    expect(m.cases[1].gaps.map((g) => g.answered)).toEqual([true, true]);
    // 6 calls of 100 in and 50 out at 1 and 2 USD per million tokens
    expect(r.spentUsd).toBeCloseTo(6 * (100 * 1e-6 + 50 * 2e-6), 10);
    const summary = buildResultsFile(r).summary[0];
    expect(summary.valid.generate).toEqual({ ok: 2, of: 2 });
    expect(summary.gaps).toEqual({ answered: 2, of: 2, detectedByFilter: 2 });
    expect(summary.stopReasons).toEqual({ end_turn: 6 });
  });

  it("applies the pipeline's per-pass caps and a model's own override, and the temperature setting", async () => {
    const s = scripted(GOOD);
    await runEval({ ...base, client: s.client, models: [model("m1", { temperature: 0, maxOutputTokens: { filter: 64, extract: 100, generate: 200 } })] });
    expect(s.requests.slice(0, 3).map((q) => q.maxTokens)).toEqual([64, 100, 200]);
    expect(s.requests[0].temperature).toBe(0);
    const d = scripted(GOOD);
    await runEval({ ...base, client: d.client, models: [model("m2")] });
    expect(d.requests.slice(0, 3).map((q) => q.maxTokens)).toEqual([256, 2048, 2048]);
    expect(d.requests[0].temperature).toBeNull();
  });

  it("flags a gap that was filled in, and counts invented details and banned terms", async () => {
    const s = scripted({
      ...GOOD,
      extractB: JSON.stringify({ observations: ["Talked quietly to self"], test_scores: [{ instrument: "X", name: "Y", value: "88" }], quotes: [], family_context: [] }),
      generateB: JSON.stringify({ content: "Client B suffers from a delay, scored 88 on 5 May 2024 with Ms Rivera.", flags: [] }),
    });
    const r = await runEval({ ...base, client: s.client, models: [model("m1")] });
    const b = r.models[0].cases[1];
    expect(b.gaps.map((g) => g.answered)).toEqual([false, false]);
    const gen = b.passes[2].checks;
    expect(gen).toMatchObject({ pass: "generate", invented: { numbers: 1, dates: 1, names: 1 }, bannedHits: ["suffers from"] });
    expect(buildResultsFile(r).summary[0].bannedHits).toBeGreaterThanOrEqual(1);
  });

  it("counts a fenced answer as a failure, notes that it would have parsed, and skips generate without an extraction", async () => {
    const s = scripted({ ...GOOD, extractA: "```json\n" + EXTRACT_A + "\n```" });
    const r = await runEval({ ...base, client: s.client, models: [model("m1")] });
    const a = r.models[0].cases[0];
    expect(a.passes[1]).toMatchObject({ status: "ok", strictJson: false, schemaValid: false, validIfUnfenced: true });
    expect(a.passes[2]).toMatchObject({ status: "skipped_no_extraction" });
    expect(s.requests).toHaveLength(5);
  });

  it("makes no retry: a bad answer is one call", async () => {
    const s = scripted({ ...GOOD, filterA: "not json" });
    await runEval({ ...base, client: s.client, models: [model("m1")], cases: [cases[0]] });
    expect(s.requests.filter((q) => q.system.startsWith("Task: classification"))).toHaveLength(1);
  });

  it("reports a model as not available, once, and carries on with the next model", async () => {
    const calls: string[] = [];
    const client: ConverseClient = {
      async converse(request) {
        calls.push(request.modelId);
        if (request.modelId === "test.gone") throw Object.assign(new Error("secret detail that must not be kept"), { name: "ResourceNotFoundException" });
        return { text: FILTER_A, stopReason: "end_turn", inputTokens: 1, outputTokens: 1 };
      },
    };
    const r = await runEval({ ...base, client, models: [model("gone"), model("here")], cases: [cases[0]] });
    expect(r.models[0]).toMatchObject({ label: "gone", status: "not_available", reason: "ResourceNotFoundException", cases: [] });
    expect(calls.filter((c) => c === "test.gone")).toHaveLength(1);
    expect(r.models[1].status).toBe("ok");
    expect(JSON.stringify(r)).not.toContain("secret detail");
  });

  it("reports a model with no id as not available and one with no price as skipped, without calling", async () => {
    const s = scripted(GOOD);
    const r = await runEval({ ...base, client: s.client, models: [model("a", { bedrockModelId: null }), model("b", { inputPerMTokUsd: null })] });
    expect(r.models.map((m) => [m.status, m.reason])).toEqual([
      ["not_available", "no_model_id"],
      ["skipped", "no_price"],
    ]);
    expect(s.requests).toHaveLength(0);
  });

  it("records a failed call by error name only and goes on with the next pass", async () => {
    let n = 0;
    const client: ConverseClient = {
      async converse(request) {
        n += 1;
        if (n === 1) throw Object.assign(new Error("slow down, with details"), { name: "ThrottlingException" });
        return { text: request.system.startsWith("Task: extraction") ? EXTRACT_A : GENERATE_A, stopReason: "end_turn", inputTokens: 1, outputTokens: 1 };
      },
    };
    const r = await runEval({ ...base, client, models: [model("m1")], cases: [cases[0]] });
    expect(r.models[0].status).toBe("ok");
    expect(r.models[0].cases[0].passes.map((p) => [p.status, p.errorCode])).toEqual([
      ["error", "ThrottlingException"],
      ["ok", null],
      ["ok", null],
    ]);
    expect(JSON.stringify(r)).not.toContain("with details");
  });

  it("times a call out, aborts it, and records a timeout", async () => {
    let signal: AbortSignal | undefined;
    const client: ConverseClient = {
      converse(request) {
        signal = request.signal;
        return new Promise<ConverseResponse>(() => {});
      },
    };
    const r = await runEval({ ...base, client, models: [model("m1")], cases: [cases[0]], timeoutMs: 20 });
    expect(r.models[0].cases[0].passes[0]).toMatchObject({ status: "timeout", errorCode: "timeout" });
    expect(signal?.aborted).toBe(true);
  });

  it("stops hard when the budget would be passed, before the call, and says so", async () => {
    // $1000 per million tokens: each call reports 100 in and 100 out ($0.20), but the extract pass's worst case (a 2048-token answer) is over $2.
    const s = scripted(GOOD, { inputTokens: 100, outputTokens: 100 });
    const pricey = { inputPerMTokUsd: 1000, outputPerMTokUsd: 1000 };
    const r = await runEval({ ...base, client: s.client, models: [model("m1", pricey), model("m2", pricey)], budgetUsd: 1 });
    expect(r.budgetStopped).toBe(true);
    expect(s.requests).toHaveLength(1);
    expect(r.spentUsd).toBeLessThanOrEqual(1);
    expect(r.models[0].cases[0].passes.map((p) => p.status)).toEqual(["ok", "skipped_budget", "skipped_budget"]);
    expect(r.models[1]).toMatchObject({ status: "skipped", reason: "budget" });
  });

  it("counts refusals by stop reason and by words, and keeps every stop reason", async () => {
    const s = scripted(GOOD, { stopReason: "content_filtered" });
    const r = await runEval({ ...base, client: s.client, models: [model("m1")], cases: [cases[0]] });
    const summary = buildResultsFile(r).summary[0];
    expect(summary.refusals).toBe(3);
    expect(summary.stopReasons).toEqual({ content_filtered: 3 });
    const words = scripted({ ...GOOD, filterA: "I'm sorry, I can't help with that." });
    const r2 = await runEval({ ...base, client: words.client, models: [model("m1")], cases: [cases[0]] });
    expect(r2.models[0].cases[0].passes[0]).toMatchObject({ refusal: true, schemaValid: false });
  });

  it("keeps no notes, no model text, no methodology text in the result", async () => {
    const s = scripted(GOOD);
    const r = await runEval({ ...base, client: s.client, models: [model("m1")] });
    const json = JSON.stringify(buildResultsFile(r));
    for (const secret of ["Stayed seated", "Talked quietly", "Client A", "Client B", "stayed seated and scored", "STAND-IN", "Likes to draw"]) expect(json).not.toContain(secret);
    expect(r.models[0].cases[0].passes[0].outputSha256).toMatch(/^[0-9a-f]{16}$/);
    // and the answers' words were really there to leak
    expect(JSON.stringify(s.requests)).toContain("STAND-IN");
  });
});

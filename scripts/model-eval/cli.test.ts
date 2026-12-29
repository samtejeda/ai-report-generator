import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runCli, type CliIo } from "./cli";
import type { ConverseClient } from "./runner";

const DIR = import.meta.dirname;
const FIXTURES = path.join(DIR, "fixtures");

let tmp: string;
let methodologyFile: string;
let modelsFile: string;

beforeAll(() => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "model-eval-test-"));
  methodologyFile = path.join(tmp, "methodology.json");
  // Stand-in text for the tests only: obviously not a methodology.
  writeFileSync(methodologyFile, JSON.stringify({ role: "TEST STAND-IN ROLE TEXT" }));
  modelsFile = path.join(tmp, "models.json");
  writeFileSync(
    modelsFile,
    JSON.stringify({
      region: "us-east-2",
      models: [
        { label: "model-one", bedrockModelId: "test.one", inputPerMTokUsd: 1, outputPerMTokUsd: 2 },
        { label: "model-two", bedrockModelId: null, inputPerMTokUsd: null, outputPerMTokUsd: null },
      ],
    }),
  );
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function harness(createClient?: CliIo["createClient"]) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = { out: (l) => out.push(l), err: (l) => err.push(l), createClient, now: () => new Date("2026-01-02T03:04:05.000Z") };
  return { io, out, err };
}

const args = (...extra: string[]) => ["--cases", FIXTURES, "--methodology", methodologyFile, "--models", modelsFile, ...extra];

describe("dry run (the default)", () => {
  it("prints models, cases, passes, tokens and cost, and never builds a client or touches the network", async () => {
    const createClient = vi.fn();
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const { io, out } = harness(createClient);
    expect(await runCli(args(), io)).toBe(0);
    vi.unstubAllGlobals();
    const text = out.join("\n");
    expect(text).toContain("DRY RUN: no network call is made");
    expect(text).toContain("case-a");
    expect(text).toContain("case-b (2 seeded gaps)");
    expect(text).toContain("filter, extract, generate");
    expect(text).toMatch(/model-one: 6 calls, up to ~\d+ tokens in, up to ~\d+ out, up to ~\$/);
    expect(text).toContain("model-two");
    expect(text).toContain("no model id");
    expect(text).toContain("Budget: $5.00");
    expect(createClient).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not print the methodology text or any notes", async () => {
    const { io, out } = harness();
    await runCli(args(), io);
    const text = out.join("\n");
    expect(text).not.toContain("STAND-IN");
    expect(text).not.toContain("Client A");
  });
});

describe("argument handling", () => {
  it("refuses an unknown option, so there is no way to pass a key, and never echoes the value", async () => {
    const { io, err } = harness();
    expect(await runCli(args("--secret-access-key", "placeholder-not-a-real-value"), io)).toBe(3);
    expect(err.join("\n")).not.toContain("placeholder-not-a-real-value");
  });

  it("refuses a profile value that looks like an access key id", async () => {
    const { io, err } = harness();
    const looksLikeKeyId = "AK" + "IA" + "X".repeat(16); // built at run time: not a real id, and not a literal a scanner could mistake for one
    expect(await runCli(args("--profile", looksLikeKeyId), io)).toBe(3);
    expect(err.join("\n")).not.toContain(looksLikeKeyId);
  });

  it("requires cases and methodology, and checks the budget", async () => {
    expect(await runCli(["--cases", FIXTURES], harness().io)).toBe(3);
    expect(await runCli(args("--budget", "0"), harness().io)).toBe(3);
    expect(await runCli(args("--budget", "abc"), harness().io)).toBe(3);
    expect(await runCli(args("--only", "nope"), harness().io)).toBe(3);
  });

  it("refuses a case that is not marked synthetic, and a placeholder methodology", async () => {
    const cases = mkdtempSync(path.join(tmp, "cases-"));
    writeFileSync(path.join(cases, "x.json"), JSON.stringify({ id: "x", sectionKey: "s", notes: "n", seededGaps: [] }));
    const a = harness();
    expect(await runCli(["--cases", cases, "--methodology", methodologyFile, "--models", modelsFile], a.io)).toBe(1);
    expect(a.err.join("\n")).toContain("x.json");
    const placeholder = path.join(tmp, "placeholder.json");
    writeFileSync(placeholder, JSON.stringify({ placeholder: true }));
    const b = harness();
    expect(await runCli(["--cases", FIXTURES, "--methodology", placeholder, "--models", modelsFile], b.io)).toBe(1);
  });
});

describe("real run (fake client)", () => {
  let outDir: string;
  beforeEach(() => {
    outDir = mkdtempSync(path.join(tmp, "out-"));
  });

  const client: ConverseClient = {
    async converse(request) {
      const filter = request.system.startsWith("Task: classification");
      const extract = request.system.startsWith("Task: extraction");
      const text = filter
        ? JSON.stringify({ template: "psychoeducational-evaluation", sufficient: true, sensitive_content_detected: false, missing_fields: [] })
        : extract
          ? JSON.stringify({ observations: ["x"], test_scores: [], quotes: [], family_context: [] })
          : JSON.stringify({ content: "Text. [Please provide]", flags: ["insufficient_input"] });
      return { text, stopReason: "end_turn", inputTokens: 10, outputTokens: 5 };
    },
  };

  it("needs --run, builds the client from region and profile only, prints a table, and writes a results file with no text in it", async () => {
    const createClient = vi.fn(async () => client);
    const { io, out } = harness(createClient);
    expect(await runCli(args("--run", "--profile", "eval-profile", "--out", outDir), io)).toBe(0);
    expect(createClient).toHaveBeenCalledWith({ region: "us-east-2", profile: "eval-profile" });
    const text = out.join("\n");
    expect(text).toContain("REAL RUN");
    expect(text).toContain("model-one");
    expect(text).toContain("model not available");

    const files = readdirSync(outDir);
    expect(files).toEqual(["eval-2026-01-02T03-04-05-000Z.json"]);
    const raw = readFileSync(path.join(outDir, files[0]), "utf8");
    const json = JSON.parse(raw);
    expect(json.summary.map((s: { label: string; status: string }) => [s.label, s.status])).toEqual([
      ["model-one", "ok"],
      ["model-two", "not_available"],
    ]);
    for (const forbidden of ["Client A", "Client B", "STAND-IN", "[Please provide]", "Text."]) expect(raw).not.toContain(forbidden);
  });

  it("reports a missing SDK with a clear message and exit 2", async () => {
    const { SdkMissingError } = await import("./bedrock");
    const { io, err } = harness(async () => {
      throw new SdkMissingError();
    });
    expect(await runCli(args("--run", "--out", outDir), io)).toBe(2);
    expect(err.join("\n")).toContain("not installed");
    expect(readdirSync(outDir)).toEqual([]);
  });

  it("an unexpected failure prints a fixed sentence, not the error", async () => {
    const { io, err } = harness(async () => {
      throw new Error("ECHOED-INPUT-MARKER");
    });
    expect(await runCli(args("--run", "--out", outDir), io)).toBe(1);
    expect(err.join("\n")).not.toContain("ECHOED-INPUT-MARKER");
  });
});

describe("the real entry point", () => {
  it("runs under plain Node (type stripping plus the resolve hook) as a dry run, with no network and no SDK", () => {
    const root = path.resolve(DIR, "..", "..");
    const output = execFileSync(process.execPath, ["--import", "./scripts/model-eval/register.mjs", "scripts/model-eval/run.ts", ...args()], { cwd: root, encoding: "utf8", timeout: 60_000 });
    expect(output).toContain("DRY RUN");
    expect(output).toContain("model-one");
  });
});

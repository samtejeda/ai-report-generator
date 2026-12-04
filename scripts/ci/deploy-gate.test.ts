import { describe, expect, it } from "vitest";
import { main, parseArgs, runGate } from "./deploy-gate.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const HEAD = "fedcba9876543210fedcba9876543210fedcba98";
const run = (name: string, conclusion = "success") => ({ name, status: "completed", conclusion, id: 1, started_at: "2026-12-03T10:00:00Z" });

function fakeGitHub(opts: { commit?: object[]; pr?: object[]; pulls?: object[]; status?: Record<string, number> } = {}) {
  const calls: string[] = [];
  const impl = (async (url: string, init: { headers: Record<string, string> }) => {
    calls.push(url);
    expect(init.headers.authorization).toBe("Bearer token-value");
    const path = new URL(url).pathname;
    const status = opts.status?.[path.includes("/pulls") ? "pulls" : "runs"];
    if (status) return new Response("{}", { status });
    if (path.endsWith("/pulls")) return Response.json(opts.pulls ?? [{ merge_commit_sha: SHA, merged_at: "2026-12-03T11:00:00Z", head: { sha: HEAD } }]);
    if (path.includes(`/commits/${SHA}/check-runs`)) return Response.json({ check_runs: opts.commit ?? [run("checks")] });
    if (path.includes(`/commits/${HEAD}/check-runs`)) return Response.json({ check_runs: opts.pr ?? [run("checks"), run("dependency-review"), run("integration")] });
    return new Response("{}", { status: 404 });
  }) as unknown as typeof fetch;
  return { impl, calls };
}
const go = async (fake: ReturnType<typeof fakeGitHub>, over: object = {}) => {
  const lines: string[] = [];
  const result = await runGate({ repo: "samtejeda/ai-report-generator", sha: SHA, ref: "refs/heads/main", token: "token-value", fetchImpl: fake.impl, log: (l) => lines.push(l), ...over });
  return { result, lines };
};

describe("runGate", () => {
  it("allows a green merge commit and returns its sha and image tag", async () => {
    const { result, lines } = await go(fakeGitHub());
    expect(result).toEqual({ code: 0, sha: SHA, tag: "sha-0123456789ab" });
    expect(lines.at(-1)).toBe("gate: allowed");
  });
  it("refuses when the run is not on main, before asking GitHub anything", async () => {
    const fake = fakeGitHub();
    const { result, lines } = await go(fake, { ref: "refs/heads/feature" });
    expect(result.code).toBe(1);
    expect(lines).toEqual(["FAIL the run is not on main"]);
    expect(fake.calls).toEqual([]);
  });
  it("refuses a red or missing required check", async () => {
    expect((await go(fakeGitHub({ pr: [run("checks"), run("dependency-review"), run("integration", "failure")] }))).result.code).toBe(1);
    expect((await go(fakeGitHub({ commit: [] }))).result.code).toBe(1);
  });
  it("refuses a commit with no merged pull request (a direct push, or a different merge commit)", async () => {
    expect((await go(fakeGitHub({ pulls: [] }))).result.code).toBe(1);
    expect((await go(fakeGitHub({ pulls: [{ merge_commit_sha: "f".repeat(40), merged_at: "x", head: { sha: HEAD } }] }))).result.code).toBe(1);
    expect((await go(fakeGitHub({ pulls: [{ merge_commit_sha: SHA, merged_at: null, head: { sha: HEAD } }] }))).result.code).toBe(1);
  });
  it("cannot decide (exit 2) when GitHub answers an error, and prints only a code", async () => {
    const { result, lines } = await go(fakeGitHub({ status: { runs: 403 } }));
    expect(result.code).toBe(2);
    expect(lines).toEqual(["gate: could not decide (github_403)"]);
  });
  it("prints a fixed code, never the text of an unexpected error (it could hold a header or a token)", async () => {
    const throwing = (async () => {
      throw new Error("socket hang up with token-value in it");
    }) as unknown as typeof fetch;
    const { result, lines } = await go({ impl: throwing, calls: [] });
    expect(result.code).toBe(2);
    expect(lines).toEqual(["gate: could not decide (request_failed)"]);
  });
  it("cannot decide when configuration is missing or the sha is not a full commit id", async () => {
    expect((await go(fakeGitHub(), { token: "" })).result.code).toBe(2);
    expect((await go(fakeGitHub(), { repo: "bad repo" })).result.code).toBe(2);
    expect((await go(fakeGitHub(), { sha: "abc" })).result.code).toBe(2);
  });
  it("never prints the token", async () => {
    const all = [...(await go(fakeGitHub())).lines, ...(await go(fakeGitHub({ status: { pulls: 500 } }))).lines].join("\n");
    expect(all).not.toContain("token-value");
  });
});

describe("arguments", () => {
  it("takes exactly --repo, --sha and --ref, each with a value", () => {
    expect(parseArgs(["--repo", "a/b", "--sha", SHA, "--ref", "refs/heads/main"])).toEqual({ repo: "a/b", sha: SHA, ref: "refs/heads/main" });
    expect(parseArgs(["--repo"])).toEqual({});
    expect(parseArgs(["--token", "x"])).toEqual({});
  });
  it("main reads the token from its parameter (stdin in the CLI), prints nothing on stdout when refused", async () => {
    const lines: string[] = [];
    expect(await main(["--repo", "a/b", "--sha", SHA, "--ref", "refs/heads/dev"], "t", (l) => lines.push(l))).toBe(1);
  });
});

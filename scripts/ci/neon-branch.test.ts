import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Fail, NAME_PREFIX, SWEEP_MAX_AGE_SECONDS, TTL_SECONDS, branchName, connectionFromCreateResponse, createBranch, deleteBranch,
  isDeletableCiBranch, main, readApiSettings, sweep, waitForDatabase,
} from "./neon-branch.mjs";

// A fake Neon API in memory: no network, no real key. The strings below are made up.
const KEY = "napi_FAKEKEYFAKEKEYFAKEKEYFAKEKEY0123456789";
const PROJECT = "fake-project-123456";
const PASSWORD = "FakePassw0rdFakePassw0rd";
const NOW = Date.parse("2026-12-02T12:00:00Z");
const ENV = { NEON_API_KEY: KEY, NEON_PROJECT_ID: PROJECT, GITHUB_RUN_ID: "555", GITHUB_RUN_ATTEMPT: "1" };

type Branch = { id: string; name: string; parent_id?: string; default?: boolean; protected?: boolean; created_at: string; expires_at?: string };
type Reply = { status: number; body?: unknown };
type CreateBody = { branch: { name: string; expires_at: string; parent_id?: string }; endpoints: unknown[] };
type Resp = { branch: { id: string; name: string; parent_id?: string; default?: boolean }; endpoints: { id: string; host: string; branch_id?: string }[]; connection_uris: { connection_uri: string }[] };

function fakeNeon(opts: { branches?: Branch[]; createReplies?: Reply[]; deleteStatus?: number; listStatus?: number } = {}) {
  const branches: Branch[] = opts.branches ?? [{ id: "br-root-0001", name: "main", default: true, created_at: "2026-01-01T00:00:00Z" }];
  const calls: { method: string; path: string; auth: string | null; body: CreateBody | undefined }[] = [];
  const createReplies = [...(opts.createReplies ?? [])];
  let n = 0;
  const fetchImpl = (async (input: unknown, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
    const url = String(input);
    const p = url.replace("https://console.neon.tech/api/v2/projects/" + PROJECT, "");
    const method = init.method ?? "GET";
    const body = (init.body ? JSON.parse(init.body) : undefined) as CreateBody;
    calls.push({ method, path: p, auth: init.headers?.authorization ?? null, body });
    const send = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
    if (method === "POST" && p === "/branches") {
      const scripted = createReplies.shift();
      if (scripted) return send(scripted.status, scripted.body ?? { message: "SECRET-LOOKING ERROR BODY " + PASSWORD });
      n++;
      const id = `br-new-${n}`;
      const branch: Branch = { id, name: body.branch.name, parent_id: "br-root-0001", created_at: new Date(NOW).toISOString(), expires_at: body.branch.expires_at };
      branches.push(branch);
      const host = `ep-new-${n}.us-east-2.aws.neon.tech`;
      return send(201, {
        branch,
        endpoints: [{ id: `ep-new-${n}`, host, branch_id: id }],
        connection_uris: [{ connection_uri: `postgresql://neondb_owner:${PASSWORD}@${host}/neondb?sslmode=require&channel_binding=require` }],
      });
    }
    if (method === "GET" && p === "/branches") return send(opts.listStatus ?? 200, { branches });
    if (method === "DELETE" && p.startsWith("/branches/")) {
      const id = p.slice("/branches/".length);
      const status = opts.deleteStatus ?? 200;
      if (status === 200) {
        const i = branches.findIndex((b) => b.id === id);
        if (i >= 0) branches.splice(i, 1);
      }
      return send(status, {});
    }
    return send(500, {});
  }) as unknown as typeof fetch;
  return { fetchImpl, branches, calls };
}

function ioFor(neon: ReturnType<typeof fakeNeon>, extra: Record<string, string> = {}) {
  const lines: string[] = [];
  const sleeps: number[] = [];
  let clock = NOW;
  const envFile: string[] = [];
  return {
    io: {
      env: { ...ENV, ...extra } as Record<string, string | undefined>,
      fetch: neon.fetchImpl,
      sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
      now: () => clock,
      log: (l: string): void => {
        lines.push(l);
      },
      appendEnv: (t: string): void => {
        envFile.push(t);
      },
    },
    lines, sleeps, envFile,
  };
}

describe("names and settings", () => {
  it("names a branch from the run id and attempt, with an optional suffix", () => {
    expect(branchName(ENV)).toBe("ci-run-555-1");
    expect(branchName(ENV, "smoke")).toBe("ci-run-555-1-smoke");
    expect(() => branchName({ ...ENV, GITHUB_RUN_ID: "5; rm" })).toThrow(Fail);
    expect(() => branchName({}, "x")).toThrow(Fail);
    expect(() => branchName(ENV, "Bad Suffix")).toThrow(Fail);
  });
  it("refuses missing or odd settings with a fixed message that never contains the value", () => {
    expect(() => readApiSettings({ NEON_PROJECT_ID: PROJECT })).toThrow("NEON_API_KEY is not set");
    expect(() => readApiSettings({ NEON_API_KEY: KEY })).toThrow("NEON_PROJECT_ID is not set");
    expect(() => readApiSettings({ NEON_API_KEY: KEY, NEON_PROJECT_ID: "a/../b" })).toThrow("does not look like a project id");
    try {
      readApiSettings({ NEON_API_KEY: "has space " + KEY, NEON_PROJECT_ID: PROJECT });
    } catch (e) {
      expect((e as Error).message).not.toContain(KEY);
    }
  });
});

describe("isDeletableCiBranch (the only gate for every delete)", () => {
  const ok = { id: "br-abc-123", name: "ci-run-1-1", parent_id: "br-root-0001" };
  it("accepts a child CI branch", () => expect(isDeletableCiBranch(ok)).toBe(true));
  it("refuses the root, the default, protected, parentless and wrongly named branches", () => {
    expect(isDeletableCiBranch({ ...ok, default: true })).toBe(false);
    expect(isDeletableCiBranch({ ...ok, primary: true })).toBe(false);
    expect(isDeletableCiBranch({ ...ok, protected: true })).toBe(false);
    expect(isDeletableCiBranch({ ...ok, parent_id: undefined })).toBe(false);
    expect(isDeletableCiBranch({ ...ok, parent_id: "" })).toBe(false);
    expect(isDeletableCiBranch({ ...ok, name: "main" })).toBe(false);
    expect(isDeletableCiBranch({ ...ok, name: "dev" })).toBe(false);
    expect(isDeletableCiBranch({ ...ok, name: "my-ci-run-1" })).toBe(false);
    expect(isDeletableCiBranch({ ...ok, id: "../x" })).toBe(false);
    expect(isDeletableCiBranch(null)).toBe(false);
    expect(isDeletableCiBranch("ci-run-1")).toBe(false);
  });
});

describe("create", () => {
  it("creates a TTL'd child branch with a small compute, masks every secret BEFORE writing the env file, and writes the URL and host", async () => {
    const neon = fakeNeon();
    const { io, lines, envFile } = ioFor(neon);
    // Record the order of log lines and env writes.
    const order: string[] = [];
    const log = io.log;
    io.log = (l) => {
      order.push(l.startsWith("::add-mask::") ? "mask" : "log");
      log(l);
    };
    const append = io.appendEnv;
    io.appendEnv = (t) => {
      order.push("env");
      append(t);
    };
    await createBranch(io);
    const post = neon.calls.find((c) => c.method === "POST")! as { auth: string | null; body: CreateBody };
    expect(post.auth).toBe(`Bearer ${KEY}`);
    expect(post.body.branch.name).toBe("ci-run-555-1");
    expect(post.body.branch.expires_at).toBe(new Date(NOW + TTL_SECONDS * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"));
    expect(post.body.endpoints).toEqual([{ type: "read_write", autoscaling_limit_min_cu: 0.25, autoscaling_limit_max_cu: 1 }]);
    expect(post.body.branch.parent_id).toBeUndefined(); // the project's default branch
    expect(order.lastIndexOf("mask")).toBeLessThan(order.indexOf("env"));
    const env = envFile.join("");
    expect(env).toContain("CI_DATABASE_URL=postgresql://neondb_owner:" + PASSWORD + "@ep-new-1.us-east-2.aws.neon.tech/neondb?sslmode=require\n");
    expect(env).not.toContain("channel_binding");
    expect(env).toContain("CI_DATABASE_HOST=ep-new-1.us-east-2.aws.neon.tech\n");
    const masks = lines.filter((l) => l.startsWith("::add-mask::")).map((l) => l.slice(12));
    for (const secret of [PASSWORD, "ep-new-1.us-east-2.aws.neon.tech", "br-new-1", PROJECT, KEY]) expect(masks, secret).toContain(secret);
    const printed = lines.filter((l) => !l.startsWith("::add-mask::")).join("\n");
    for (const secret of [PASSWORD, KEY, PROJECT, "ep-new-1", "br-new-1"]) expect(printed).not.toContain(secret);
  });
  it("uses the suffix for a second branch in the same run", async () => {
    const neon = fakeNeon();
    const { io } = ioFor(neon, { NEON_BRANCH_SUFFIX: "smoke" });
    await createBranch(io);
    expect(neon.branches.map((b) => b.name)).toContain("ci-run-555-1-smoke");
  });
  it("retries a 500 with backoff and then succeeds", async () => {
    const neon = fakeNeon({ createReplies: [{ status: 500 }, { status: 503 }] });
    const { io, sleeps } = ioFor(neon);
    await createBranch(io);
    expect(sleeps.slice(0, 2)).toEqual([2000, 5000]);
    expect(neon.calls.filter((c) => c.method === "POST").length).toBe(3);
  });
  it("gives up after the retries on a server that keeps failing, with a fixed message and no body", async () => {
    const neon = fakeNeon({ createReplies: [{ status: 500 }, { status: 500 }, { status: 500 }, { status: 500 }] });
    const { io, lines } = ioFor(neon);
    await expect(createBranch(io)).rejects.toThrow(/did not answer the create request \(HTTP 500\) after retries; nothing was created/);
    expect(lines.join("\n")).not.toContain(PASSWORD);
  });
  it("a wrong key or project id (401, 403, 404) stops at once: one call, no retry, no sweep", async () => {
    for (const status of [401, 403, 404]) {
      const neon = fakeNeon({ createReplies: [{ status }] });
      const { io, sleeps } = ioFor(neon);
      await expect(createBranch(io)).rejects.toThrow(`Neon rejected the API key or the project id (HTTP ${status}); nothing was created`);
      expect(neon.calls.length).toBe(1);
      expect(sleeps).toEqual([]);
    }
  });
  it("a refusal that looks like the branch limit frees stale CI branches, waits, then succeeds", async () => {
    const stale: Branch = { id: "br-stale-1", name: "ci-run-1-1", parent_id: "br-root-0001", created_at: new Date(NOW - 5 * 3600_000).toISOString() };
    const young: Branch = { id: "br-young-1", name: "ci-run-2-1", parent_id: "br-root-0001", created_at: new Date(NOW - 600_000).toISOString() };
    const neon = fakeNeon({
      branches: [{ id: "br-root-0001", name: "main", default: true, created_at: "2026-01-01T00:00:00Z" }, stale, young],
      createReplies: [{ status: 422, body: { message: "limit" } }],
    });
    const { io, lines } = ioFor(neon);
    await createBranch(io);
    const names = neon.branches.map((b) => b.name);
    expect(names).not.toContain("ci-run-1-1"); // stale: freed
    expect(names).toContain("ci-run-2-1"); // a young run's branch is never touched
    expect(names).toContain("main");
    expect(lines.join("\n")).toContain("Neon refused the branch (HTTP 422)");
  });
  it("a limit that never clears fails after 10 minutes with a fixed message", async () => {
    const neon = fakeNeon({ createReplies: Array.from({ length: 60 }, () => ({ status: 422 })) });
    const { io } = ioFor(neon);
    await expect(createBranch(io)).rejects.toThrow(/refused to create the branch \(HTTP 422\) for 10 minutes; the project may be at its branch limit/);
  });
});

describe("connectionFromCreateResponse (its own branch, never pooled)", () => {
  const good = (): Resp => ({
    branch: { id: "br-new-1", name: "ci-run-1-1", parent_id: "br-root-0001" },
    endpoints: [{ id: "ep-1", host: "ep-a.example.neon.tech", branch_id: "br-new-1" }],
    connection_uris: [{ connection_uri: `postgresql://u:${PASSWORD}@ep-a.example.neon.tech/neondb` }],
  });
  it("accepts the good response", () => expect(connectionFromCreateResponse(good(), "ci-run-1-1").host).toBe("ep-a.example.neon.tech"));
  it("refuses: a different branch name, a default branch, a pooled host, a foreign endpoint, a host that is not the endpoint's, no URI", () => {
    const cases: [string, (r: Resp) => void][] = [
      ["name", (r) => { r.branch.name = "other"; }],
      ["default", (r) => { r.branch.default = true; }],
      ["no parent", (r) => { delete r.branch.parent_id; }],
      ["pooled", (r) => { r.connection_uris[0].connection_uri = `postgresql://u:${PASSWORD}@ep-a-pooler.example.neon.tech/neondb`; r.endpoints[0].host = "ep-a-pooler.example.neon.tech"; }],
      ["endpoint of another branch", (r) => { r.endpoints[0].branch_id = "br-other-9"; }],
      ["host differs", (r) => { r.endpoints[0].host = "ep-b.example.neon.tech"; }],
      ["no uri", (r) => { r.connection_uris = []; }],
      ["no endpoint", (r) => { r.endpoints = []; }],
      ["no password", (r) => { r.connection_uris[0].connection_uri = "postgresql://u@ep-a.example.neon.tech/neondb"; }],
      ["not postgres", (r) => { r.connection_uris[0].connection_uri = "https://u:p@ep-a.example.neon.tech/neondb"; }],
    ];
    for (const [label, mutate] of cases) {
      const r = good();
      mutate(r);
      expect(() => connectionFromCreateResponse(r, "ci-run-1-1"), label).toThrow(Fail);
    }
  });
});

describe("delete (by name, never fails the job)", () => {
  const mine: Branch = { id: "br-mine-1", name: "ci-run-555-1", parent_id: "br-root-0001", created_at: new Date(NOW).toISOString() };
  const other: Branch = { id: "br-other-1", name: "ci-run-777-1", parent_id: "br-root-0001", created_at: new Date(NOW).toISOString() };
  const root: Branch = { id: "br-root-0001", name: "main", default: true, created_at: "2026-01-01T00:00:00Z" };
  it("deletes exactly this run's branch and nothing else", async () => {
    const neon = fakeNeon({ branches: [root, mine, other] });
    const { io } = ioFor(neon);
    expect(await deleteBranch(io)).toBe(0);
    expect(neon.branches.map((b) => b.id)).toEqual(["br-root-0001", "br-other-1"]);
  });
  it("is fine when the branch was never created", async () => {
    const neon = fakeNeon({ branches: [root] });
    const { io, lines } = ioFor(neon);
    expect(await deleteBranch(io)).toBe(0);
    expect(lines.join("\n")).toContain("does not exist");
    expect(neon.calls.some((c) => c.method === "DELETE")).toBe(false);
  });
  it("a failed delete or list is a warning, exit 0, and says the expiry and sweep will remove it", async () => {
    const a = ioFor(fakeNeon({ branches: [root, mine], deleteStatus: 500 }));
    expect(await deleteBranch(a.io)).toBe(0);
    expect(a.lines.join("\n")).toMatch(/::warning::Could not delete the database branch ci-run-555-1 \(HTTP 500\)/);
    const b = ioFor(fakeNeon({ listStatus: 500 }));
    expect(await deleteBranch(b.io)).toBe(0);
    expect(b.lines.join("\n")).toMatch(/::warning::Could not list the branches/);
  });
  it("refuses to delete a protected branch that happens to carry the run's name", async () => {
    const neon = fakeNeon({ branches: [root, { ...mine, protected: true }] });
    const { io, lines } = ioFor(neon);
    await deleteBranch(io);
    expect(neon.calls.some((c) => c.method === "DELETE")).toBe(false);
    expect(lines.join("\n")).toContain("Refusing to delete");
  });
  it("never touches a branch whose name is not a CI run name, whatever the run id says", async () => {
    const dev: Branch = { id: "br-dev-0001", name: "dev", parent_id: "br-root-0001", created_at: "2026-01-02T00:00:00Z" };
    const neon = fakeNeon({ branches: [root, dev] });
    const { io } = ioFor(neon);
    await deleteBranch(io);
    expect(neon.branches.length).toBe(2);
  });
});

describe("sweep", () => {
  const age = (h: number) => new Date(NOW - h * 3600_000).toISOString();
  const root: Branch = { id: "br-root-0001", name: "main", default: true, created_at: age(5000) };
  it("deletes only CI child branches older than 4 hours", async () => {
    const neon = fakeNeon({
      branches: [
        root,
        { id: "br-old-001", name: "ci-run-1-1", parent_id: root.id, created_at: age(4.5) },
        { id: "br-old-002", name: "ci-run-2-1-smoke", parent_id: root.id, created_at: age(30) },
        { id: "br-new-001", name: "ci-run-3-1", parent_id: root.id, created_at: age(3.9) },
        { id: "br-dev-001", name: "dev", parent_id: root.id, created_at: age(900) },
        { id: "br-test-01", name: "test", parent_id: root.id, created_at: age(900) },
        { id: "br-odd-0001", name: "ci-run-9-1", parent_id: root.id, created_at: "not a date" },
        { id: "br-prot-001", name: "ci-run-8-1", parent_id: root.id, protected: true, created_at: age(50) },
      ],
    });
    const { io, lines } = ioFor(neon);
    expect(await sweep(io)).toBe(0);
    expect(neon.branches.map((b) => b.name).sort()).toEqual(["ci-run-3-1", "ci-run-8-1", "ci-run-9-1", "dev", "main", "test"]);
    expect(lines.join("\n")).toContain("Sweep: 2 stale CI branches deleted, 3 left alone, 0 could not be deleted.");
    expect(SWEEP_MAX_AGE_SECONDS).toBe(4 * 3600);
  });
  it("never lists names or ids in the log, only counts, and exits 1 when a delete failed", async () => {
    const neon = fakeNeon({ branches: [root, { id: "br-old-001", name: "ci-run-1-1", parent_id: root.id, created_at: age(9) }], deleteStatus: 500 });
    const { io, lines } = ioFor(neon);
    expect(await sweep(io)).toBe(1);
    expect(lines.join("\n")).not.toMatch(/br-old|ci-run-1-1/);
  });
});

describe("wait", () => {
  it("returns as soon as the compute answers", async () => {
    let tries = 0;
    const lines: string[] = [];
    await waitForDatabase({ env: { CI_DATABASE_URL: "postgresql://u:p@h/d" }, sleep: async () => undefined, log: (l) => lines.push(l), connect: async () => { if (++tries < 3) throw new Error("starting"); } });
    expect(tries).toBe(3);
  });
  it("fails with a fixed message when the compute never starts, without printing the connection error", async () => {
    await expect(waitForDatabase({ env: { CI_DATABASE_URL: "postgresql://u:SECRETPW@h/d" }, sleep: async () => undefined, log: () => undefined, connect: async () => { throw new Error("password SECRETPW wrong at h"); } }))
      .rejects.toThrow(/did not accept connections in 3 minutes/);
    await expect(waitForDatabase({ env: {}, sleep: async () => undefined, log: () => undefined, connect: async () => undefined })).rejects.toThrow("CI_DATABASE_URL is not set");
  });
});

describe("main (the CLI)", () => {
  it("prints a fixed usage line for an unknown command and exits 2", async () => {
    expect(await main(["bogus"], {})).toBe(2);
  });
  it("exits 1 with a fixed message when settings are missing, and never prints a value", async () => {
    const out: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => out.push(a.join(" "));
    try {
      expect(await main(["create"], { NEON_API_KEY: KEY, GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" })).toBe(1);
    } finally {
      console.error = orig;
    }
    expect(out.join("\n")).toBe("neon-branch create FAILED: NEON_PROJECT_ID is not set");
  });
  it("an unexpected error is reduced to a constant: its own message (which could hold a path or a value) is never printed", async () => {
    const out: string[] = [];
    const orig = console.error;
    const realFetch = globalThis.fetch;
    console.error = (...a: unknown[]) => out.push(a.join(" "));
    globalThis.fetch = fakeNeon().fetchImpl;
    try {
      // appendFileSync on a missing directory throws an Error whose message contains the path.
      expect(await main(["create"], { ...ENV, GITHUB_ENV: "/nonexistent-dir-SECRETPATH/env" })).toBe(1);
    } finally {
      console.error = orig;
      globalThis.fetch = realFetch;
    }
    expect(out.join("\n")).toBe("neon-branch create FAILED: unexpected error");
  });
  it("writes the env file for real through GITHUB_ENV (with a fake fetch)", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "neonenv-"));
    const file = path.join(dir, "env");
    fs.writeFileSync(file, "");
    const realFetch = globalThis.fetch;
    const neon = fakeNeon();
    globalThis.fetch = neon.fetchImpl;
    const orig = console.log;
    const out: string[] = [];
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    try {
      expect(await main(["create"], { ...ENV, GITHUB_ENV: file })).toBe(0);
    } finally {
      globalThis.fetch = realFetch;
      console.log = orig;
    }
    expect(fs.readFileSync(file, "utf8")).toMatch(/^CI_DATABASE_URL=postgresql:\/\/neondb_owner:.*\nCI_DATABASE_HOST=ep-new-1\./);
    expect(out.filter((l) => !l.startsWith("::add-mask::")).join("\n")).not.toContain(PASSWORD);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("the workflow wiring (static checks of ci.yml)", () => {
  const ci = fs.readFileSync(path.resolve(import.meta.dirname, "../../.github/workflows/ci.yml"), "utf8");
  const tests = ci.slice(ci.indexOf("  integration-tests:"), ci.indexOf("\n  integration:\n"));
  it("the NAME_PREFIX the workflow's guards rely on is ci-run-", () => expect(NAME_PREFIX).toBe("ci-run-"));
  it("the integration-tests job no longer reads the old shared-database secrets", () => {
    expect(tests).not.toContain("secrets.CI_DATABASE_URL");
    expect(tests).not.toContain("secrets.CI_DATABASE_HOST");
  });
  it("the Neon API key is visible to the create and delete steps only", () => {
    const uses = [...tests.matchAll(/secrets\.NEON_API_KEY/g)].length;
    expect(uses).toBe(3); // the settings check, create, delete
    const afterInstall = tests.slice(tests.indexOf("- name: Install"));
    const installStep = afterInstall.slice(0, afterInstall.indexOf("\n      #"));
    expect(installStep).not.toContain("NEON");
    const testSteps = tests.slice(tests.indexOf("Integration tests (database layer)"), tests.indexOf("Delete this run's database branch"));
    expect(testSteps.length).toBeGreaterThan(1000); // the thirteen suite steps
    expect(testSteps).not.toContain("NEON");
  });
  it("the database is deleted in a step that runs always(), and the group is per ref with cancel-in-progress", () => {
    expect(tests).toMatch(/if: \$\{\{ always\(\) \}\}[\s\S]*neon-branch\.mjs delete/);
    expect(tests).toMatch(/group: integration-\$\{\{ github\.event_name \}\}-\$\{\{ github\.ref \}\}\s+cancel-in-progress: true/);
    expect(tests).not.toContain("group: integration-db");
  });
});

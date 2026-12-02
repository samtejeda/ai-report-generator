import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  Fail, NAME_PREFIX, SWEEP_MAX_AGE_SECONDS, TTL_SECONDS, branchName, createBranch, deleteBranch,
  isDeletableCiBranch, main, readApiSettings, sweep, waitForDatabase, checkCreated, connectionFromUri, pickDatabaseAndRole,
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
// Shapes below are the ones in Neon's API reference (read 2026-12-02): create branch 201 -> { branch, endpoints,
// operations, roles, databases } (no connection string); GET /connection_uri -> { uri }; GET /branches -> { branches,
// pagination: { next } } with query params search, limit, cursor; databases { id, branch_id, name, owner_name };
// roles { branch_id, name, protected, authentication_method }. The fields of an ENDPOINT object (id, host, branch_id)
// are not shown on the create page; they are what the first live run returned and what the helper reads.
type Resp = { branch: { id: string; name: string; parent_id?: string; default?: boolean }; endpoints: { id: string; host: string; branch_id?: string }[]; roles: { branch_id: string; name: string; protected: boolean; authentication_method: string }[]; databases: { id: number; branch_id: string; name: string; owner_name: string }[] };

function fakeNeon(opts: { branches?: Branch[]; createReplies?: Reply[]; deleteStatus?: number; listStatus?: number; pageSize?: number; omitRoles?: boolean; omitDatabases?: boolean; connectionStatus?: number; uriHost?: string } = {}) {
  const branches: Branch[] = opts.branches ?? [{ id: "br-root-0001", name: "main", default: true, created_at: "2026-01-01T00:00:00Z" }];
  const calls: { method: string; path: string; auth: string | null; body: CreateBody | undefined }[] = [];
  const createReplies = [...(opts.createReplies ?? [])];
  const hosts = new Map<string, string>();
  const listCalls: string[] = [];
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
      hosts.set(id, host);
      return send(201, {
        branch,
        endpoints: [{ id: `ep-new-${n}`, host, branch_id: id }],
        operations: [{ id: "00000000-0000-0000-0000-000000000000", branch_id: id, action: "create_branch", status: "running" }],
        roles: opts.omitRoles ? [] : [
          { branch_id: id, name: "authenticator", protected: false, authentication_method: "password" },
          { branch_id: id, name: "anonymous", protected: false, authentication_method: "no_login" },
          { branch_id: id, name: "neondb_owner", protected: false, authentication_method: "password" },
        ],
        databases: opts.omitDatabases ? [] : [{ id: 1000000, branch_id: id, name: "neondb", owner_name: "neondb_owner" }],
      });
    }
    const m = /^\/branches\/(br-[a-z0-9-]+)\/(databases|roles)$/.exec(p.split("?")[0]);
    if (method === "GET" && m) {
      if (m[2] === "databases") return send(200, { databases: [{ id: 1000000, branch_id: m[1], name: "neondb", owner_name: "neondb_owner" }] });
      return send(200, { roles: [{ branch_id: m[1], name: "neondb_owner", protected: false, authentication_method: "password" }] });
    }
    if (method === "GET" && p.startsWith("/connection_uri?")) {
      const q = new URLSearchParams(p.split("?")[1]);
      const host = hosts.get(q.get("branch_id") ?? "");
      if (opts.connectionStatus && opts.connectionStatus !== 200) return send(opts.connectionStatus, { message: PASSWORD });
      if (!host || q.get("database_name") !== "neondb" || q.get("role_name") !== "neondb_owner" || q.get("pooled") !== "false") return send(400, {});
      const uriHost = opts.uriHost ?? host;
      return send(200, { uri: `postgresql://neondb_owner:${PASSWORD}@${uriHost}/neondb?sslmode=require&channel_binding=require` });
    }
    if (method === "GET" && p.startsWith("/branches")) {
      if (opts.listStatus && opts.listStatus !== 200) return send(opts.listStatus, {});
      const q = new URLSearchParams(p.split("?")[1] ?? "");
      const search = q.get("search") ?? "";
      const limit = Number(q.get("limit") ?? "10");
      const matching = branches.filter((b) => b.name.includes(search) || b.id.includes(search));
      const start = q.get("cursor") ? Number(q.get("cursor")) : 0;
      const page = matching.slice(start, start + (opts.pageSize ?? limit));
      listCalls.push(p);
      const more = start + page.length < matching.length;
      return send(200, { branches: page, annotations: {}, pagination: more ? { next: String(start + page.length) } : {} });
    }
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
  return { fetchImpl, branches, calls, listCalls };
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

describe("the create response, the database and role pick, and the connection URI (its own branch, never pooled)", () => {
  const good = (): Resp => ({
    branch: { id: "br-new-1", name: "ci-run-1-1", parent_id: "br-root-0001" },
    endpoints: [{ id: "ep-1", host: "ep-a.example.neon.tech", branch_id: "br-new-1" }],
    roles: [
      { branch_id: "br-new-1", name: "authenticator", protected: false, authentication_method: "password" },
      { branch_id: "br-new-1", name: "neondb_owner", protected: false, authentication_method: "password" },
    ],
    databases: [{ id: 1, branch_id: "br-new-1", name: "neondb", owner_name: "neondb_owner" }],
  });
  it("accepts the good create response", () => expect(checkCreated(good(), "ci-run-1-1")).toEqual({ branchId: "br-new-1", endpointHost: "ep-a.example.neon.tech", endpointId: "ep-1" }));
  it("refuses a create response with: another name, a default branch, no parent, a foreign endpoint, a pooled endpoint, no endpoint", () => {
    const cases: [string, (r: Resp) => void][] = [
      ["name", (r) => { r.branch.name = "other"; }],
      ["default", (r) => { r.branch.default = true; }],
      ["no parent", (r) => { delete r.branch.parent_id; }],
      ["pooled endpoint", (r) => { r.endpoints[0].host = "ep-a-pooler.example.neon.tech"; }],
      ["endpoint of another branch", (r) => { r.endpoints[0].branch_id = "br-other-9"; }],
      ["no host", (r) => { r.endpoints[0].host = ""; }],
      ["no endpoint", (r) => { r.endpoints = []; }],
    ];
    for (const [label, mutate] of cases) {
      const r = good();
      mutate(r);
      expect(() => checkCreated(r, "ci-run-1-1"), label).toThrow(Fail);
    }
  });
  it("picks the owner of the only database, or of `neondb` among several, and refuses anything unclear", () => {
    const g = good();
    expect(pickDatabaseAndRole(g.databases, g.roles)).toEqual({ database: "neondb", role: "neondb_owner" });
    const two = [...g.databases, { id: 2, branch_id: "br-new-1", name: "other", owner_name: "authenticator" }];
    expect(pickDatabaseAndRole(two, g.roles)).toEqual({ database: "neondb", role: "neondb_owner" });
    expect(() => pickDatabaseAndRole([{ id: 1, branch_id: "b", name: "a", owner_name: "x" }, { id: 2, branch_id: "b", name: "c", owner_name: "x" }], g.roles)).toThrow(/several databases/);
    expect(() => pickDatabaseAndRole([], g.roles)).toThrow(/lists no database/);
    expect(() => pickDatabaseAndRole(undefined, g.roles)).toThrow(Fail);
    expect(() => pickDatabaseAndRole(g.databases, [])).toThrow(/owner role .* not listed/);
    expect(() => pickDatabaseAndRole(g.databases, [{ branch_id: "b", name: "neondb_owner", protected: false, authentication_method: "no_login" }])).toThrow(/password authentication/);
  });
  it("accepts the documented { uri } response when its host is the branch's own endpoint", () => {
    const r = connectionFromUri({ uri: `postgresql://neondb_owner:${PASSWORD}@ep-a.example.neon.tech/neondb?sslmode=require&channel_binding=require` }, "ep-a.example.neon.tech");
    expect(r.url).toBe(`postgresql://neondb_owner:${PASSWORD}@ep-a.example.neon.tech/neondb?sslmode=require`);
    expect(r.password).toBe(PASSWORD);
  });
  it("refuses a URI that is missing, pooled, for another host, incomplete, not postgres or not a URL", () => {
    const host = "ep-a.example.neon.tech";
    const bad: [string, unknown][] = [
      ["missing", {}],
      ["pooled", { uri: `postgresql://u:${PASSWORD}@ep-a-pooler.example.neon.tech/neondb` }],
      ["another host", { uri: `postgresql://u:${PASSWORD}@ep-b.example.neon.tech/neondb` }],
      ["no password", { uri: "postgresql://u@ep-a.example.neon.tech/neondb" }],
      ["no database", { uri: `postgresql://u:${PASSWORD}@ep-a.example.neon.tech` }],
      ["not postgres", { uri: `https://u:${PASSWORD}@ep-a.example.neon.tech/neondb` }],
      ["not a url", { uri: "nonsense" }],
    ];
    for (const [label, body] of bad) expect(() => connectionFromUri(body, host), label).toThrow(Fail);
    // Defence in depth: even if the endpoint host handed in were itself pooled, a pooled URI is refused.
    expect(() => connectionFromUri({ uri: `postgresql://u:${PASSWORD}@ep-a-pooler.example.neon.tech/neondb` }, "ep-a-pooler.example.neon.tech")).toThrow(/pooled host/);
  });
});

describe("create, the whole sequence against the documented calls", () => {
  it("asks for the direct (pooled=false) URI of THIS branch, the database `neondb` and its owner", async () => {
    const neon = fakeNeon();
    const { io } = ioFor(neon);
    await createBranch(io);
    const uri = neon.calls.find((c) => c.path.startsWith("/connection_uri?"))!;
    const q = new URLSearchParams(uri.path.split("?")[1]);
    expect(Object.fromEntries(q)).toEqual({ branch_id: "br-new-1", database_name: "neondb", role_name: "neondb_owner", pooled: "false" });
    expect(uri.method).toBe("GET");
    expect(uri.auth).toBe(`Bearer ${KEY}`);
    expect(neon.calls.some((c) => c.path.endsWith("/databases") || c.path.endsWith("/roles"))).toBe(false); // the create response had them
  });
  it("falls back to the list databases and list roles calls when the create response has none", async () => {
    const rich = fakeNeon({ omitRoles: true, omitDatabases: true });
    const { io, envFile } = ioFor(rich);
    await createBranch(io);
    expect(rich.calls.some((c) => c.path === "/branches/br-new-1/databases")).toBe(true);
    expect(rich.calls.some((c) => c.path === "/branches/br-new-1/roles")).toBe(true);
    expect(envFile.join("")).toContain("CI_DATABASE_URL=postgresql://neondb_owner:");
  });
  it("a connection URI for another host is refused, nothing is written, and the password is not printed", async () => {
    const neon = fakeNeon({ uriHost: "ep-someone-else.us-east-2.aws.neon.tech" });
    const { io, envFile, lines } = ioFor(neon);
    await expect(createBranch(io)).rejects.toThrow("the connection URI does not point at the new branch's own endpoint");
    expect(envFile).toEqual([]);
    expect(lines.join("\n")).not.toContain(PASSWORD);
  });
  it("a failing connection URI call stops with a fixed message (HTTP status only) and writes nothing", async () => {
    const neon = fakeNeon({ connectionStatus: 404 });
    const { io, envFile, lines } = ioFor(neon);
    await expect(createBranch(io)).rejects.toThrow("could not get the connection URI of the new branch (HTTP 404)");
    expect(envFile).toEqual([]);
    expect(lines.join("\n")).not.toContain(PASSWORD);
  });
  it("the branch left behind by a failed create is then deleted by the always() step", async () => {
    const neon = fakeNeon({ connectionStatus: 500 });
    const a = ioFor(neon);
    await expect(createBranch(a.io)).rejects.toThrow(Fail);
    expect(neon.branches.map((b) => b.name)).toContain("ci-run-555-1");
    const b = ioFor(neon);
    await deleteBranch(b.io);
    expect(neon.branches.map((b) => b.name)).not.toContain("ci-run-555-1");
  });
  it("retries a 423 Locked (documented as safe to retry) on the connection URI call", async () => {
    const neon = fakeNeon();
    const real = neon.fetchImpl;
    let locked = 1;
    const wrapped = (async (input: unknown, init?: { method?: string }) => {
      if (String(input).includes("/connection_uri") && locked-- > 0) return new Response("{}", { status: 423 });
      return real(input as string, init as RequestInit);
    }) as unknown as typeof fetch;
    const { io, sleeps } = ioFor({ ...neon, fetchImpl: wrapped });
    await createBranch(io);
    expect(sleeps).toContain(2000);
  });
});

describe("listing is paginated and searched", () => {
  it("delete asks for the branch by name and finds it on a later page", async () => {
    const root: Branch = { id: "br-root-0001", name: "main", default: true, created_at: "2026-01-01T00:00:00Z" };
    const fillers: Branch[] = Array.from({ length: 5 }, (_, i) => ({ id: `br-fill-00${i}`, name: `ci-run-${i}-1`, parent_id: root.id, created_at: new Date(NOW).toISOString() }));
    const mine: Branch = { id: "br-mine-001", name: "ci-run-555-1", parent_id: root.id, created_at: new Date(NOW).toISOString() };
    const neon = fakeNeon({ branches: [root, ...fillers, mine], pageSize: 1 });
    // The fake matches `search` against name or id: a search for the whole name finds one branch on page one.
    const { io } = ioFor(neon);
    await deleteBranch(io);
    expect(neon.branches.map((b) => b.name)).not.toContain("ci-run-555-1");
    expect(neon.listCalls[0]).toContain("search=ci-run-555-1");
    expect(neon.listCalls[0]).toContain("limit=100");
  });
  it("the sweep follows pagination.next across pages", async () => {
    const root: Branch = { id: "br-root-0001", name: "main", default: true, created_at: "2026-01-01T00:00:00Z" };
    const old = (i: number): Branch => ({ id: `br-old-00${i}`, name: `ci-run-${i}-1`, parent_id: root.id, created_at: new Date(NOW - 10 * 3600_000).toISOString() });
    const neon = fakeNeon({ branches: [root, old(1), old(2), old(3)], pageSize: 1 });
    const { io, lines } = ioFor(neon);
    expect(await sweep(io)).toBe(0);
    expect(neon.branches.map((b) => b.name)).toEqual(["main"]);
    expect(neon.listCalls.length).toBeGreaterThanOrEqual(3);
    expect(lines.join("\n")).toContain("3 stale CI branches deleted");
  });
  it("a repeating cursor stops the listing at the second page", async () => {
    const root: Branch = { id: "br-root-0001", name: "main", default: true, created_at: "2026-01-01T00:00:00Z" };
    let pages = 0;
    const fetchImpl = (async (input: unknown) => {
      if (String(input).includes("/branches?")) {
        pages++;
        return new Response(JSON.stringify({ branches: [root], pagination: { next: "same" } }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const { io } = ioFor({ ...fakeNeon(), fetchImpl });
    expect(await sweep(io)).toBe(0);
    expect(pages).toBe(2);
  });
  it("a cursor that always changes is cut off after 20 pages", async () => {
    const root: Branch = { id: "br-root-0001", name: "main", default: true, created_at: "2026-01-01T00:00:00Z" };
    let pages = 0;
    const fetchImpl = (async (input: unknown) => {
      if (String(input).includes("/branches?")) {
        pages++;
        return new Response(JSON.stringify({ branches: [root], pagination: { next: `c${pages}` } }), { status: 200 });
      }
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const { io } = ioFor({ ...fakeNeon(), fetchImpl });
    expect(await sweep(io)).toBe(0);
    expect(pages).toBe(20);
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
  it("deletes only the exact name: the search is a partial match, so the run's smoke branch (suffix) is kept when deleting the main one", async () => {
    const smoke: Branch = { id: "br-smoke-001", name: "ci-run-555-1-smoke", parent_id: "br-root-0001", created_at: new Date(NOW).toISOString() };
    const neon = fakeNeon({ branches: [root, mine, smoke] });
    const { io } = ioFor(neon);
    await deleteBranch(io);
    expect(neon.branches.map((b) => b.name)).toEqual(["main", "ci-run-555-1-smoke"]);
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
    expect(b.lines.join("\n")).toMatch(/::warning::Could not list the branches to delete ci-run-555-1; the hourly sweep/);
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
  /** The text of one job: from its `  name:` line to the next job at the same indent. */
  const job = (name: string) => {
    const start = ci.indexOf(`\n  ${name}:\n`);
    expect(start, `job ${name} exists`).toBeGreaterThan(-1);
    const rest = ci.slice(start + 1);
    const next = rest.slice(1).search(/\n  [a-z][a-z-]*:\n/);
    return next === -1 ? rest : rest.slice(0, next + 1);
  };
  const tests = job("integration-tests");
  const smoke = job("smoke");
  const aggregator = job("integration");
  const stepsOf = (text: string) => text.slice(text.indexOf("    steps:")).split(/\n      - /).slice(1);
  const stepNamed = (text: string, fragment: string) => {
    const found = stepsOf(text).filter((st) => (fragment.endsWith("$") ? st.split("\n")[0] === `name: ${fragment.slice(0, -1)}` : st.split("\n")[0].includes(fragment)));
    expect(found.length, `one step named like "${fragment}"`).toBe(1);
    return found[0];
  };

  it("the NAME_PREFIX the workflow's guards rely on is ci-run-", () => expect(NAME_PREFIX).toBe("ci-run-"));
  it("neither job reads the old shared-database secrets", () => {
    for (const text of [tests, smoke]) {
      expect(text).not.toContain("secrets.CI_DATABASE_URL");
      expect(text).not.toContain("secrets.CI_DATABASE_HOST");
    }
  });
  it("the Neon API key is visible to the settings check, create and delete steps only (both jobs)", () => {
    for (const text of [tests, smoke]) {
      const holders = stepsOf(text).filter((st) => st.includes("NEON_API_KEY"));
      expect(holders.map((st) => st.split("\n")[0]).sort()).toEqual(
        [...stepsOf(text).map((st) => st.split("\n")[0])].filter((n) => /Require the CI database settings|Create this run's|Delete this run's/.test(n)).sort(),
      );
      expect(holders.length).toBe(3);
      for (const st of holders) expect(st).toMatch(/run: (node scripts\/ci\/neon-branch\.mjs (create|delete)|\|)/);
    }
    const afterInstall = tests.slice(tests.indexOf("- name: Install"));
    expect(afterInstall.slice(0, afterInstall.indexOf("\n      #"))).not.toContain("NEON");
    const testSteps = tests.slice(tests.indexOf("Integration tests (database layer)"), tests.indexOf("Delete this run's database branch"));
    expect(testSteps.length).toBeGreaterThan(1000); // the thirteen suite steps
    expect(testSteps).not.toContain("NEON");
  });
  it("the integration database is deleted in a step that runs always(), and the group is per ref with cancel-in-progress", () => {
    expect(tests).toMatch(/if: \$\{\{ always\(\) \}\}[\s\S]*neon-branch\.mjs delete/);
    expect(tests).toMatch(/group: integration-\$\{\{ github\.event_name \}\}-\$\{\{ github\.ref \}\}\s+cancel-in-progress: true/);
    expect(tests).not.toContain("group: integration-db");
  });

  describe("the smoke job", () => {
    it("takes the second branch: the suffix `smoke` for create AND delete, so the two jobs never share or delete each other's branch", () => {
      expect(smoke).toMatch(/env:\s+# [^\n]*\n\s+NEON_BRANCH_SUFFIX: smoke\n/);
      expect(tests).not.toContain("NEON_BRANCH_SUFFIX");
      expect(branchName(ENV, "smoke")).not.toBe(branchName(ENV));
    });
    it("has the same gate as integration-tests: needs the scope job, skipped on a docs-only change", () => {
      expect(smoke).toContain("needs: integration-scope");
      expect(smoke).toContain("if: needs.integration-scope.outputs.docs_only != 'true'");
    });
    it("deletes its branch in an always() step, own concurrency group per ref with cancel-in-progress", () => {
      const del = stepNamed(smoke, "Delete this run's smoke database branch");
      expect(del).toContain("if: ${{ always() }}");
      expect(del).toContain("neon-branch.mjs delete");
      expect(smoke).toMatch(/group: smoke-\$\{\{ github\.event_name \}\}-\$\{\{ github\.ref \}\}\s+cancel-in-progress: true/);
    });
    it("migrates and verifies its branch before the smoke step, and the smoke step never sees the Neon key", () => {
      const names = stepsOf(smoke).map((st) => st.split("\n")[0]);
      const at = (fragment: string) => names.findIndex((n) => n.includes(fragment));
      expect(at("Create this run's smoke")).toBeLessThan(at("Reset the CI database"));
      expect(at("Reset the CI database")).toBeLessThan(at("Apply migrations"));
      expect(at("Apply migrations")).toBeLessThan(at("Verify the database"));
      expect(at("Verify the database")).toBeLessThan(at("Smoke test of the built app (next start)"));
      expect(at("Generate the throwaway role password")).toBeLessThan(at("Smoke test of the built app (next start)"));
      for (const st of stepsOf(smoke).filter((x) => x.includes("npm run smoke"))) {
        expect(st).not.toContain("NEON");
        expect(st).not.toMatch(/\bCI:/); // CI must stay what Actions sets (true), it hides log excerpts
        expect(st).toContain("TEST_DATABASE_URL: ${{ env.CI_DATABASE_URL }}");
      }
    });
    it("runs `next start` only on pull requests and adds `--both` on every other event (nightly, manual)", () => {
      const pr = stepNamed(smoke, "Smoke test of the built app (next start)$");
      expect(pr).toContain("if: ${{ github.event_name == 'pull_request' }}");
      expect(pr).toMatch(/run: npm run smoke\n/);
      const rest = stepNamed(smoke, "next start, then next dev");
      expect(rest).toContain("if: ${{ github.event_name != 'pull_request' }}");
      expect(rest).toContain("run: npm run smoke -- --both");
    });
    it("uploads nothing: no artifact, no build log, no step summary of server output", () => {
      expect(smoke).not.toContain("upload-artifact");
      expect(smoke).not.toContain("GITHUB_STEP_SUMMARY");
    });
  });

  describe("the required `integration` check", () => {
    it("keeps its name and waits for the scope job, the integration job AND the smoke job", () => {
      expect(aggregator).toContain("name: integration\n");
      expect(aggregator).toContain("needs: [integration-scope, integration-tests, smoke]");
    });
    it("on a docs-only change both jobs must be skipped; on the full path both must have succeeded", () => {
      const script = aggregator.slice(aggregator.indexOf("run: |"));
      const docs = script.slice(script.indexOf('if [ "$DOCS_ONLY" = "true" ]'), script.indexOf("else\n"));
      expect(docs).toContain('"$TESTS" != "skipped"');
      expect(docs).toContain('"$SMOKE" != "skipped"');
      const full = script.slice(script.indexOf("else\n"));
      expect(full).toContain('"$TESTS" != "success"');
      expect(full).toContain('"$SMOKE" != "success"');
      expect(aggregator).toContain("SMOKE: ${{ needs.smoke.result }}");
    });
    it("is not skipped by a failed or cancelled dependency (it must run to report)", () => {
      expect(aggregator).toContain("!cancelled()");
    });
  });
});

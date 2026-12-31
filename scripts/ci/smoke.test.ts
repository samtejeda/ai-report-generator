import { describe, expect, it } from "vitest";
import { totpCode } from "./totp.mjs";
import {
  ERROR_MARKER,
  SIGN_IN_LIMIT,
  applySetCookies,
  buildManifest,
  CONTAINER_PORT,
  IMAGE_CHECK_COUNT,
  checkBase,
  cookieHeader,
  dockerRunArgs,
  envFileText,
  findStaticAssetPath,
  isImageReference,
  createMasker,
  endpointId,
  evaluateRun,
  isLocalBase,
  isServerError,
  makeHops,
  matchExpectation,
  parseArgs,
  parseSetCookie,
  pointsAtDevDatabase,
  scanServerLog,
  selectChecks,
} from "./smoke-lib.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { REQUEST_TIMEOUT_MS, WARMUP_TIMEOUT_MS, runChecks, runImageChecks, runSmoke, warmUp, writePrivateFile } from "./smoke.mjs";
import { SIGNED_IN_COUNT } from "./smoke-signed-in.mjs";
import { FAKE_EMAIL, FAKE_PASSWORD, fakeAuth, type Break } from "./fake-auth";

// No database, no network, no server: everything here runs in the required `checks` job.

const ORIGIN = "http://localhost:4000";

function seededRng(seed = 7) {
  let s = seed;
  return () => {
    s = (s * 48271) % 2147483647;
    return (s - 1) / 2147483646;
  };
}
const manifest = () => buildManifest({ origin: ORIGIN, runId: "abc123", hops: makeHops(seededRng()) });

describe("totpCode (RFC 6238)", () => {
  // RFC 6238 appendix B, SHA-1, secret "12345678901234567890" (base32 below). The RFC lists 8 digits;
  // the app and authenticator apps use the last 6 of the same number.
  const secret = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
  const vectors: [number, string][] = [
    [59, "287082"],
    [1111111109, "081804"],
    [1111111111, "050471"],
    [1234567890, "005924"],
    [2000000000, "279037"],
    [20000000000, "353130"],
  ];
  for (const [seconds, code] of vectors) {
    it(`gives ${code} at ${seconds} s`, () => {
      expect(totpCode(secret, seconds * 1000)).toBe(code);
    });
  }
  it("accepts base32 padding and keeps leading zeros", () => {
    expect(totpCode(`${secret}====`, 1111111109 * 1000)).toBe("081804");
  });
  it("changes with the 30 s step and not inside it", () => {
    expect(totpCode(secret, 30_000)).toBe(totpCode(secret, 59_999));
    expect(totpCode(secret, 30_000)).not.toBe(totpCode(secret, 60_000));
  });
});

describe("server-log scanner", () => {
  it("flags the error marker, Unhandled, Error:, uncaughtException and stack lines, each with its line number", () => {
    const log = [
      " ✓ Ready in 275ms",
      ` ${ERROR_MARKER} something Next caught`,
      "Unhandled Rejection: nope",
      "TypeError: Cannot read private member",
      "    at withResolvedClientIp (file.js:1:1)",
      "process emitted uncaughtException",
    ].join("\n");
    expect(scanServerLog(log).map((f) => [f.line, f.category])).toEqual([
      [2, "error_marker"],
      [3, "unhandled"],
      [4, "error_prefix"],
      [5, "stack_frame"],
      [6, "uncaught_exception"],
    ]);
  });
  it("lets ordinary Next output through", () => {
    const log = [
      "▲ Next.js 16.4.6",
      "- Local:        http://localhost:3000",
      " ✓ Ready in 275ms",
      " POST /api/auth/sign-in/email 401 in 92ms (compile: 3ms, render: 89ms)",
      " GET /api/live 200 in 5ms",
      '{"event":"mail_not_sent"}',
    ].join("\n");
    expect(scanServerLog(log)).toEqual([]);
  });
  it("exempts only an exact whole line, never a substring", () => {
    const line = "Error: known harmless line";
    expect(scanServerLog(line, [line])).toEqual([]);
    expect(scanServerLog(`  ${line}  `, [line])).toEqual([]); // surrounding whitespace is ignored
    expect(scanServerLog(`${line} and more`, [line]).length).toBe(1);
    expect(scanServerLog(line, ["Error: known"]).length).toBe(1);
  });
  it("ships with no exemptions", async () => {
    const lib = await import("./smoke-lib.mjs");
    expect(lib.LOG_EXEMPTIONS).toEqual([]);
  });
});

describe("5xx rule and expectation matching", () => {
  it("fails every 5xx and passes 4xx", () => {
    for (const status of [500, 502, 503, 599]) expect(isServerError(status)).toBe(true);
    for (const status of [200, 307, 401, 404, 429, 499]) expect(isServerError(status)).toBe(false);
    expect(matchExpectation({ status: 401 }, { status: 500 })).toEqual({ ok: false, reason: "server_error" });
    expect(matchExpectation({ status: 401 }, { status: 401 })).toEqual({ ok: true });
    expect(matchExpectation({ status: [400, 401] }, { status: 400 })).toEqual({ ok: true });
  });
  it("a 5xx fails even when the expectation lists it", () => {
    expect(matchExpectation({ status: [500] }, { status: 500 }).ok).toBe(false);
  });
  it("a missing answer and a wrong status are failures with fixed reasons", () => {
    expect(matchExpectation({ status: 200 }, { status: null })).toEqual({ ok: false, reason: "no_response" });
    expect(matchExpectation({ status: 401 }, { status: 403 })).toEqual({ ok: false, reason: "unexpected_status" });
  });
  it("checks a redirect target by path, absolute or relative", () => {
    expect(matchExpectation({ status: 307, location: "/login" }, { status: 307, location: "/login" }).ok).toBe(true);
    expect(matchExpectation({ status: 307, location: "/login" }, { status: 307, location: "http://localhost:3000/login" }).ok).toBe(true);
    expect(matchExpectation({ status: 307, location: "/login" }, { status: 307, location: "/elsewhere" })).toEqual({ ok: false, reason: "unexpected_redirect" });
    expect(matchExpectation({ status: 307, location: "/login" }, { status: 307, location: null }).ok).toBe(false);
  });
});

describe("cookies", () => {
  it("parses attributes", () => {
    expect(parseSetCookie("rg.session_token=abc.def; Path=/; Max-Age=43200; HttpOnly; Secure; SameSite=Lax")).toMatchObject({
      name: "rg.session_token", value: "abc.def", secure: true, httpOnly: true, maxAge: 43200,
    });
    expect(parseSetCookie("not a cookie")).toBeNull();
    expect(parseSetCookie("=novalue")).toBeNull();
  });
  it("keeps a Secure and a __Secure- cookie even though the test talks plain http", () => {
    const jar = applySetCookies(new Map(), ["__Secure-rg.session_token=tok; Path=/; Secure; HttpOnly; Max-Age=60", "other=1; Secure"]);
    expect(cookieHeader(jar)).toBe("__Secure-rg.session_token=tok; other=1");
  });
  it("removes an expired, zero-lifetime or emptied cookie and leaves the old jar untouched", () => {
    const start = new Map([["a", "1"], ["b", "2"], ["c", "3"], ["d", "4"]]);
    const now = Date.parse("2026-12-02T12:00:00Z");
    const next = applySetCookies(
      start,
      ["a=; Path=/", "b=2; Max-Age=0", "c=3; Expires=Wed, 01 Jan 2020 00:00:00 GMT", "d=5; Expires=Wed, 01 Jan 2031 00:00:00 GMT"],
      now,
    );
    expect([...next]).toEqual([["d", "5"]]);
    expect(start.size).toBe(4);
  });
});

describe("the manifest", () => {
  it("lists 28 checks with unique ids, 7 of them read-only", () => {
    const all = manifest();
    expect(all.length).toBe(28);
    expect(new Set(all.map((c) => c.id)).size).toBe(28);
    const readOnly = selectChecks(all, true);
    expect(readOnly.map((c) => c.id)).toEqual(["d1", "d2", "d3", "d4", "d5", "d6", "x3"]);
    expect(readOnly.every((c) => c.method === "GET")).toBe(true);
    expect(selectChecks(all, false)).toBe(all);
  });
  it("every POST carries an Origin: the app's own, except the one cross-site check", () => {
    for (const c of manifest().filter((c) => c.method === "POST")) {
      const expected = c.id === "x1" ? "https://smoke-other-site.invalid" : ORIGIN;
      expect(c.headers?.origin, c.id).toBe(expected);
    }
  });
  it("the burst sends one real last hop with a different forged first entry and private header each time", () => {
    const burst = manifest().filter((c) => c.id.startsWith("c"));
    expect(burst.length).toBe(SIGN_IN_LIMIT + 1);
    const xff = burst.map((c) => c.headers!["x-forwarded-for"].split(",").map((s) => s.trim()));
    expect(new Set(xff.map((e) => e[e.length - 1])).size).toBe(1);
    expect(new Set(xff.map((e) => e[0])).size).toBe(SIGN_IN_LIMIT + 1);
    expect(new Set(burst.map((c) => c.headers!["x-resolved-client-ip"])).size).toBe(SIGN_IN_LIMIT + 1);
    expect(burst.map((c) => c.expect.status)).toEqual([...Array(SIGN_IN_LIMIT).fill(401), 429]);
  });
  it("each check group gets its own real hop, all documentation addresses", () => {
    const hops = makeHops(seededRng(3));
    const values = Object.values(hops);
    expect(new Set(values).size).toBe(values.length);
    for (const ip of values) expect(ip).toMatch(/^(198\.51\.100\.|203\.0\.113\.|2001:db8::)/);
  });
  it("a made-up address, never a real one", () => {
    const body = JSON.parse(manifest().find((c) => c.id === "a1")!.body!);
    expect(body.email).toMatch(/@example\.invalid$/);
  });
});

describe("run verdict", () => {
  const ok = (id: string) => ({ id, ok: true });
  it("passes only when every check ran and passed, the log is clean and the server stayed up", () => {
    expect(evaluateRun({ expectedCount: 2, results: [ok("a"), ok("b")], logFindings: [], serverExit: null })).toEqual({ exitCode: 0, problems: [] });
  });
  it("fails a run that did fewer checks than the manifest lists", () => {
    const v = evaluateRun({ expectedCount: 3, results: [ok("a"), ok("b")], logFindings: [], serverExit: null });
    expect(v.exitCode).toBe(1);
    expect(v.problems[0]).toMatch(/^count_mismatch: ran 2 checks, manifest lists 3/);
  });
  it("fails a run that did more checks than the manifest lists", () => {
    expect(evaluateRun({ expectedCount: 1, results: [ok("a"), ok("b")], logFindings: [], serverExit: null }).exitCode).toBe(1);
  });
  it("fails on a failed check, a log finding and an early server exit", () => {
    expect(evaluateRun({ expectedCount: 1, results: [{ id: "a", ok: false, reason: "server_error" }], logFindings: [], serverExit: null }).problems).toEqual(["check_failed: a (server_error)"]);
    expect(evaluateRun({ expectedCount: 0, results: [], logFindings: [{ line: 4, category: "error_marker" }], serverExit: null }).problems).toEqual(["server_log: line 4 (error_marker)"]);
    expect(evaluateRun({ expectedCount: 0, results: [], logFindings: [], serverExit: { code: 1, signal: null } }).problems).toEqual(["server_exited_early: code 1, signal none"]);
  });
});

/** A stand-in for the app: answers like the real one should, with a rate limit keyed by the chosen forwarded entry. */
function fakeApp(
  opts: {
    key?: "last" | "first" | "none";
    status?: (path: string, method: string) => number | undefined;
    /** Answers first (the signed-in half of the app); undefined hands the request to the public part below. */
    extra?: (req: { method: string; path: string; headers: Headers; body?: BodyInit | null }) => Response | undefined;
  } = {},
) {
  const counts = new Map<string, number>();
  const calls: { method: string; path: string; headers: Headers; init?: RequestInit }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    const method = init?.method ?? "GET";
    calls.push({ method, path: url.pathname, headers, init });
    const forced = opts.status?.(url.pathname, method);
    if (forced !== undefined) return new Response(null, { status: forced });
    const extra = opts.extra?.({ method, path: url.pathname, headers, body: init?.body as BodyInit | null | undefined });
    if (extra) return extra;
    if (url.pathname === "/api/live" || url.pathname === "/api/health" || url.pathname === "/login") return new Response("ok", { status: 200 });
    if (url.pathname === "/api/clients" || /^\/api\/reports\/[0-9a-f-]{36}\/generation$/.test(url.pathname)) return new Response("{}", { status: 401 });
    if (url.pathname === "/account") return new Response(null, { status: 307, headers: { location: `${ORIGIN}/login` } });
    if (url.pathname === "/api/auth/sign-up/email" || url.pathname === "/api/auth/get-session") return new Response("{}", { status: 404 });
    if (url.pathname === "/api/auth/sign-out") {
      if (!(headers.get("content-type") ?? "").includes("json")) return new Response("{}", { status: 200 });
      try {
        JSON.parse(String(init?.body ?? ""));
        return new Response("{}", { status: 200 });
      } catch {
        return new Response("{}", { status: 400 });
      }
    }
    if (url.pathname === "/api/auth/sign-in/email") {
      if (headers.get("origin") !== ORIGIN) return new Response("{}", { status: 403 });
      const raw = headers.get("x-forwarded-for") ?? "";
      const entries = raw.split(",").map((s) => s.trim());
      const usable = raw.length <= 2048 && raw !== "" && entries[entries.length - 1] !== "";
      const mode = opts.key ?? "last";
      const key = mode === "none" ? "all" : !usable ? "shared" : mode === "first" ? entries[0] : entries[entries.length - 1];
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return new Response("{}", { status: n > SIGN_IN_LIMIT ? 429 : 401 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const quiet = () => undefined;

describe("runSmoke with a fake fetch", () => {
  const run = (over: Partial<Parameters<typeof runSmoke>[0]> = {}) =>
    runSmoke({ base: ORIGIN, rng: seededRng(11), runId: "r1", log: quiet, ...over });

  it("passes against an app that behaves", async () => {
    const app = fakeApp();
    const r = await run({ fetchImpl: app.fetchImpl });
    expect(r.problems).toEqual([]);
    expect(r.exitCode).toBe(0);
    expect(r.results.length).toBe(28);
    expect(app.calls.length).toBe(29); // the warm-up request plus the 28 checks
  });
  it("the warm-up is one GET /api/health BEFORE the first check, is not counted, and prints its time", async () => {
    const lines: string[] = [];
    const urls: string[] = [];
    const app = fakeApp();
    const spy = (async (u: unknown, init?: RequestInit) => {
      urls.push(String(u));
      return app.fetchImpl(u as string, init);
    }) as typeof fetch;
    let t = 1000;
    const r = await run({ fetchImpl: spy, log: (l) => lines.push(l), clock: () => (t += 250) });
    expect(urls[0]).toBe(`${ORIGIN}/api/health`);
    expect(urls.length).toBe(29);
    expect(r.results.length).toBe(28);
    expect(lines.filter((l) => l.includes("warm-up")).length).toBe(1);
    expect(lines.find((l) => l.includes("warm-up"))).toBe("smoke: warm-up GET /api/health -> 200 in 250 ms (not a check)");
    expect(lines.findIndex((l) => l.includes("warm-up"))).toBeLessThan(lines.findIndex((l) => l.startsWith("PASS ")));
    expect(lines.find((l) => l.includes("PASSED"))).toContain("28 of 28 checks ok");
  });
  it("a warm-up that gets no answer neither throws nor decides the verdict: the checks do", async () => {
    const app = fakeApp();
    let first = true;
    const flaky = (async (u: unknown, init?: RequestInit) => {
      if (first) {
        first = false;
        throw new Error("connection reset");
      }
      return app.fetchImpl(u as string, init);
    }) as typeof fetch;
    const lines: string[] = [];
    const r = await run({ fetchImpl: flaky, log: (l) => lines.push(l) });
    expect(r.exitCode).toBe(0);
    expect(lines.find((l) => l.includes("warm-up"))).toMatch(/-> no response in \d+ ms \(not a check\)/);
  });
  it("a warm-up that answers 503 is not a failure by itself (the d2 check judges /api/health)", async () => {
    const app = fakeApp();
    let first = true;
    const cold = (async (u: unknown, init?: RequestInit) => {
      if (first) {
        first = false;
        return new Response("{}", { status: 503 });
      }
      return app.fetchImpl(u as string, init);
    }) as typeof fetch;
    const r = await run({ fetchImpl: cold });
    expect(r.exitCode).toBe(0);
  });
  it("the warm-up default timeout is twice a check's (a cold Neon branch may need it), the checks keep 60 s", () => {
    expect(REQUEST_TIMEOUT_MS).toBe(60_000);
    expect(WARMUP_TIMEOUT_MS).toBe(120_000);
  });
  it("the warm-up has its own, longer timeout than a check", async () => {
    const seen: number[] = [];
    const app = fakeApp();
    const spy = (async (u: unknown, init?: RequestInit) => {
      seen.push(init?.signal ? 1 : 0);
      return app.fetchImpl(u as string, init);
    }) as typeof fetch;
    const lines: string[] = [];
    await warmUp({ base: ORIGIN, fetchImpl: spy, log: (l) => lines.push(l), label: "x", timeoutMs: 50 });
    expect(seen).toEqual([1]);
    const never = (async (_u: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
    const out = await warmUp({ base: ORIGIN, fetchImpl: never, log: (l) => lines.push(l), label: "x", timeoutMs: 20 });
    expect(out.status).toBeNull();
  });
  it("exits non-zero when a fake fetch answers 500 to everything", async () => {
    const r = await run({ fetchImpl: fakeApp({ status: () => 500 }).fetchImpl });
    expect(r.exitCode).toBe(1);
    expect(r.problems.filter((p) => p.startsWith("check_failed")).length).toBe(28);
  });
  it("exits non-zero when only one request, a sign-out, answers 500 (the #139 shape)", async () => {
    const r = await run({ fetchImpl: fakeApp({ status: (p, m) => (p === "/api/auth/sign-out" && m === "POST" ? 500 : undefined) }).fetchImpl });
    expect(r.exitCode).toBe(1);
    expect(r.problems).toContain("check_failed: b1 (server_error)");
  });
  it("a pinned answer that changes is noticed, even to another clean 4xx", async () => {
    const r = await run({ fetchImpl: fakeApp({ status: (p) => (p === "/api/auth/sign-out" ? 401 : undefined) }).fetchImpl });
    expect(r.exitCode).toBe(1);
    expect(r.problems).toContain("check_failed: b1 (unexpected_status)");
  });
  it("pins the sign-out answers the first real run saw", () => {
    const pinned = Object.fromEntries(manifest().filter((c) => c.id.startsWith("b")).map((c) => [c.id, c.expect.status]));
    expect(pinned).toEqual({ b1: 200, b2: 400, b3: 200, b4: 400 });
  });
  it("fails when the server stops answering partway (fewer checks than listed)", async () => {
    let seen = 0;
    const app = fakeApp();
    const r = await run({ fetchImpl: app.fetchImpl, isAlive: () => ++seen <= 3 });
    expect(r.exitCode).toBe(1);
    expect(r.problems.some((p) => p.startsWith("count_mismatch: ran 3 checks, manifest lists 28"))).toBe(true);
  });
  it("fails on a server-log finding and on an early server exit, even when every request was fine", async () => {
    const bad = await run({ fetchImpl: fakeApp().fetchImpl, finish: async () => ({ logText: `ok\n ${ERROR_MARKER} boom\n`, serverExit: null }) });
    expect(bad.exitCode).toBe(1);
    expect(bad.problems).toEqual(["server_log: line 2 (error_marker)"]);
    const dead = await run({ fetchImpl: fakeApp().fetchImpl, finish: async () => ({ logText: "", serverExit: { code: 137, signal: null } }) });
    expect(dead.exitCode).toBe(1);
  });
  it("a request that never answers is a failed check, not a hang", async () => {
    const never = (async (_u: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as typeof fetch;
    const r = await run({ fetchImpl: never, timeoutMs: 20, warmUpTimeoutMs: 20, readOnly: true });
    expect(r.exitCode).toBe(1);
    expect(r.problems).toContain("check_failed: d1 (no_response)");
  });
  it("sends redirect: manual and a timeout on every request", async () => {
    const app = fakeApp();
    await run({ fetchImpl: app.fetchImpl, readOnly: true });
    for (const c of app.calls) {
      expect(c.init?.redirect).toBe("manual");
      expect(c.init?.signal).toBeInstanceOf(AbortSignal);
    }
  });
});

describe("runSmoke with the signed-in path", () => {
  const CLOCK = () => 1_700_000_000_000;
  const setup = (mutation?: Break) => {
    const auth = fakeAuth({ break: mutation, clock: CLOCK });
    const app = fakeApp({ extra: auth.handler });
    const lines: string[] = [];
    const mask = createMasker([]);
    const run = (over: Partial<Parameters<typeof runSmoke>[0]> = {}) =>
      runSmoke({
        base: ORIGIN, rng: seededRng(11), runId: "r1", fetchImpl: app.fetchImpl, log: (l) => lines.push(l), mask,
        signedIn: { credentials: { email: FAKE_EMAIL, password: FAKE_PASSWORD }, countSessions: auth.countSessions, now: CLOCK },
        ...over,
      });
    return { auth, app, lines, run };
  };

  it("adds twelve checks to the 28, announces 40, and passes against an app that behaves", async () => {
    const t = setup();
    const r = await t.run();
    expect(SIGNED_IN_COUNT).toBe(12);
    expect(r.problems).toEqual([]);
    expect(r.exitCode).toBe(0);
    expect(r.results).toHaveLength(40);
    expect(t.lines[0]).toBe(`smoke: 40 checks against ${ORIGIN}`);
    expect(t.lines.at(-1)).toContain("40 of 40 checks ok");
  });

  it("runs them AFTER the public checks, from their own hop, which no other group uses", async () => {
    const t = setup();
    await t.run();
    const hops = makeHops(seededRng(11));
    const signedInHop = hops.signedIn;
    const others = Object.entries(hops).filter(([k]) => k !== "signedIn").map(([, v]) => v);
    expect(others).not.toContain(signedInHop);
    const firstSignedIn = t.app.calls.findIndex((c) => c.headers.get("x-forwarded-for") === signedInHop);
    const lastPublic = t.app.calls.map((c) => c.headers.get("x-forwarded-for")).lastIndexOf(hops.ipv6);
    expect(firstSignedIn).toBeGreaterThan(lastPublic);
    expect(t.app.calls.filter((c) => c.headers.get("x-forwarded-for") === signedInHop).length).toBeGreaterThanOrEqual(8);
  });

  it("a run without signed-in details is the same 28 as before", async () => {
    const t = setup();
    const r = await t.run({ signedIn: undefined });
    expect(r.results).toHaveLength(28);
    expect(t.lines[0]).toBe(`smoke: 28 checks against ${ORIGIN}`);
  });

  it("a read-only run never signs in, even when asked: only the seven GETs go out", async () => {
    const t = setup();
    const r = await t.run({ readOnly: true });
    expect(r.results).toHaveLength(7);
    expect(t.app.calls.every((c) => c.method === "GET")).toBe(true);
    expect(t.lines.join("\n")).not.toMatch(/s\d\d/);
  });

  it("a non-local base is still refused for writes, signed in or not, and nothing is sent", async () => {
    const t = setup();
    const r = await t.run({ base: "https://staging.example.com" });
    expect(r.exitCode).toBe(2);
    expect(t.app.calls).toHaveLength(0);
  });

  for (const [mutation, id] of [
    ["sign_out_does_not_revoke", "s08"],
    ["password_only_accepted", "s02"],
    ["verify_refused", "s04"],
    ["clients_500", "s06"],
  ] as const) {
    it(`${mutation} makes the whole run red and names ${id} only by id and reason`, async () => {
      const t = setup(mutation);
      const r = await t.run();
      expect(r.exitCode).toBe(1);
      expect(r.problems.join("\n")).toContain(`check_failed: ${id}`);
      expect(r.results).toHaveLength(40);
    });
  }

  it("prints nothing a public log must not hold, in a green run and in a red one", async () => {
    for (const m of [undefined, "sign_out_does_not_revoke", "enable_bad_body", "stale_page_shows_owner"] as const) {
      const t = setup(m);
      await t.run();
      const text = t.lines.join("\n");
      const s = t.auth.secrets();
      for (const leak of [s.password, s.secret, ...s.backupCodes, ...s.codes, ...s.cookies, FAKE_EMAIL]) expect(text, `${m}`).not.toContain(leak);
    }
  });

  it("a server that dies before the signed-in part ends fails on the count, never as a pass", async () => {
    const t = setup();
    let n = 0;
    const r = await t.run({ isAlive: () => ++n < 32 });
    expect(r.exitCode).toBe(1);
    expect(r.results.length).toBeLessThan(40);
    expect(r.problems.join("\n")).toContain("count_mismatch");
  });
});

describe("the rate-limit check (c) goes red for the right reason", () => {
  const run = (key: "last" | "first" | "none") =>
    runSmoke({ base: ORIGIN, rng: seededRng(5), runId: "r2", log: quiet, fetchImpl: fakeApp({ key }).fetchImpl });
  it("passes when the limiter counts the trusted last hop", async () => {
    expect((await run("last")).exitCode).toBe(0);
  });
  it("fails when the limiter counts the forged first entry (the bug the trusted-hop fix removed)", async () => {
    const r = await run("first");
    expect(r.exitCode).toBe(1);
    expect(r.problems).toContain("check_failed: c11 (unexpected_status)");
  });
  it("fails when nothing is limited at all", async () => {
    const r = await run("none");
    expect(r.exitCode).toBe(1);
  });
});

describe("--base and where writes may go", () => {
  it("knows which bases are local", () => {
    for (const ok of ["http://localhost:3000", "http://127.0.0.1:8080", "http://[::1]:3000", "https://localhost"]) expect(isLocalBase(ok), ok).toBe(true);
    for (const no of ["https://app.example.com", "http://localhost.evil.com", "http://127.0.0.1.evil.com", "http://localhost@evil.com", "ftp://localhost", "not a url", ""]) {
      expect(isLocalBase(no), no).toBe(false);
    }
  });
  it("refuses a non-local base outside --read-only, and never sends a request", async () => {
    const app = fakeApp();
    const r = await runSmoke({ base: "https://app.example.com", log: quiet, fetchImpl: app.fetchImpl });
    expect(r.exitCode).toBe(2);
    expect(r.problems).toEqual(["remote_base_requires_read_only"]);
    expect(app.calls.length).toBe(0);
    expect(checkBase("https://app.example.com", false)).toEqual({ ok: false, reason: "remote_base_requires_read_only" });
    expect(checkBase("nonsense", true)).toEqual({ ok: false, reason: "base_unparseable" });
  });
  it("a non-local base with --read-only sends GET requests only", async () => {
    const app = fakeApp();
    const r = await runSmoke({ base: "https://app.example.com", readOnly: true, log: quiet, fetchImpl: app.fetchImpl });
    expect(r.exitCode).toBe(0);
    expect(r.results.length).toBe(7);
    expect(app.calls.every((c) => c.method === "GET")).toBe(true);
  });
});

describe("arguments", () => {
  it("accepts the documented flags", () => {
    expect(parseArgs([])).toMatchObject({ ok: true, options: { dev: false, both: false, skipBuild: false, readOnly: false, base: null } });
    expect(parseArgs(["--dev"])).toMatchObject({ ok: true, options: { dev: true } });
    expect(parseArgs(["--both", "--skip-build"])).toMatchObject({ ok: true, options: { both: true, skipBuild: true } });
    expect(parseArgs(["--base", "https://x.example", "--read-only"])).toMatchObject({ ok: true, options: { base: "https://x.example", readOnly: true } });
  });
  it("refuses unknown, conflicting and incomplete flags", () => {
    expect(parseArgs(["--nope"])).toEqual({ ok: false, reason: "unknown_argument" });
    expect(parseArgs(["--dev", "--both"])).toEqual({ ok: false, reason: "dev_and_both_conflict" });
    expect(parseArgs(["--base"])).toEqual({ ok: false, reason: "base_needs_a_url" });
    expect(parseArgs(["--base", "--read-only"])).toEqual({ ok: false, reason: "base_needs_a_url" });
    expect(parseArgs(["--base", "http://localhost:3000", "--dev"])).toEqual({ ok: false, reason: "base_runs_no_server" });
  });
});

describe("the output is safe for a public log", () => {
  const SECRET = "s3cr3t-owner-password-value";
  const URL_WITH_PASSWORD = `postgresql://owner:${SECRET}@ep-fixture-host-000000.us-east-2.aws.neon.tech/db`;
  it("masks known secrets, database URLs and long token-like strings", () => {
    const mask = createMasker([SECRET, "abcd", undefined, "ab"]);
    const out = mask(`password ${SECRET} url ${URL_WITH_PASSWORD} token ${"a1".repeat(24)} abcd ab`);
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain("neon.tech");
    expect(out).not.toContain("a1a1a1a1");
    expect(out).toContain("postgres://***");
    expect(out.endsWith(" *** ab")).toBe(true); // "ab" is too short to treat as a secret, "abcd" is hidden
  });
  it("hides the longer secret whole when one secret contains another", () => {
    expect(createMasker(["pass", "pass-word-long"])("x pass-word-long y")).toBe("x *** y");
  });
  it("prints no request body, header value or response body, only ids, methods, paths and statuses", async () => {
    const lines: string[] = [];
    const app = fakeApp();
    await runSmoke({ base: ORIGIN, rng: seededRng(9), runId: "uniq-run-id", log: (l) => lines.push(l), fetchImpl: app.fetchImpl, mask: createMasker([SECRET]) });
    const text = lines.join("\n");
    expect(text).not.toContain("uniq-run-id");
    expect(text).not.toContain("example.invalid");
    expect(text).not.toMatch(/192\.0\.2\.|198\.51\.100\.|203\.0\.113\.|2001:db8/);
    expect(text).not.toContain("not-the-password");
    expect(lines.every((l) => /^(smoke: |PASS |FAIL |PROBLEM )/.test(l))).toBe(true);
    expect(lines.some((l) => l === "PASS a1 POST /api/auth/sign-in/email -> 401")).toBe(true);
  });
  it("masks a secret that appears in a server-log excerpt", async () => {
    const lines: string[] = [];
    await runSmoke({
      base: ORIGIN, rng: seededRng(9), log: (l) => lines.push(l), fetchImpl: fakeApp().fetchImpl, showExcerpts: true,
      mask: createMasker([SECRET]),
      finish: async () => ({ logText: `${ERROR_MARKER} failed to connect ${URL_WITH_PASSWORD} with ${SECRET}`, serverExit: null }),
    });
    const text = lines.join("\n");
    expect(text).toContain("server log line 1 (error_marker)");
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("neon.tech");
  });
  it("caps a flood: 60 identical server errors print 15 problem lines, a count and 5 excerpts", async () => {
    const lines: string[] = [];
    const flood = Array.from({ length: 20 }, () => `${ERROR_MARKER} TypeError: boom\n    at f (a.js:1:1)\n    at g (a.js:2:2)`).join("\n");
    const r = await runSmoke({
      base: ORIGIN, rng: seededRng(9), log: (l) => lines.push(l), fetchImpl: fakeApp().fetchImpl, showExcerpts: true,
      finish: async () => ({ logText: flood, serverExit: null }),
    });
    expect(r.exitCode).toBe(1);
    expect(r.problems.length).toBe(60); // the verdict still holds every finding
    expect(lines.filter((l) => l.startsWith("PROBLEM ")).length).toBe(16);
    expect(lines).toContain("PROBLEM (and 45 more not shown)");
    expect(lines.filter((l) => l.startsWith("  server log line")).length).toBe(5);
    expect(lines.some((l) => l.includes("60 server log findings"))).toBe(true);
  });
  it("prints no excerpt at all unless asked (CI sets CI, and the log is public)", async () => {
    const lines: string[] = [];
    await runSmoke({
      base: ORIGIN, rng: seededRng(9), log: (l) => lines.push(l), fetchImpl: fakeApp().fetchImpl,
      finish: async () => ({ logText: `${ERROR_MARKER} something`, serverExit: null }),
    });
    expect(lines.join("\n")).not.toContain("server log line");
    expect(lines).toContain("PROBLEM server_log: line 1 (error_marker)");
  });
});

describe("runChecks", () => {
  it("returns one result per check in order", async () => {
    const checks = selectChecks(manifest(), true);
    const results = await runChecks({ base: ORIGIN, checks, fetchImpl: fakeApp().fetchImpl, log: quiet });
    expect(results.map((r) => r.id)).toEqual(checks.map((c) => c.id));
    expect(results.every((r) => r.ok)).toBe(true);
  });
});

describe("the dev-database guard", () => {
  const test = "postgresql://o:p@ep-fixture-test-000001-pooler.us-east-2.aws.neon.tech/db";
  const devPooled = "postgresql://o:p@ep-fixture-dev-000002-pooler.us-east-2.aws.neon.tech/db";
  const devDirect = "postgresql://o:p@ep-fixture-dev-000002.us-east-2.aws.neon.tech/db";
  it("reads the endpoint, pooled or direct", () => {
    expect(endpointId(test)).toBe("ep-fixture-test-000001");
    expect(endpointId(devDirect)).toBe(endpointId(devPooled));
    expect(endpointId("nonsense")).toBeNull();
  });
  it("refuses the same endpoint as a DATABASE_URL line in .env.local, however it is quoted", () => {
    const env = `# dev\nDATABASE_URL="${devPooled}"\nDATABASE_URL_UNPOOLED=${devDirect}\nOTHER=x\n`;
    expect(pointsAtDevDatabase(devDirect, env)).toBe(true);
    expect(pointsAtDevDatabase(devPooled, `export DATABASE_URL='${devDirect}'`)).toBe(true);
    expect(pointsAtDevDatabase(test, env)).toBe(false);
    expect(pointsAtDevDatabase(test, "")).toBe(false);
  });
});

describe("the container image mode", () => {
  it("accepts --image <reference> and nothing else for the image", () => {
    expect(parseArgs(["--image", "aireport:local"])).toEqual({ ok: true, options: { dev: false, both: false, skipBuild: false, readOnly: false, base: null, image: "aireport:local" } });
    expect(parseArgs(["--image", "123.dkr.ecr.us-east-1.amazonaws.com/app@sha256:abc", "--read-only"]).ok).toBe(true);
    for (const bad of [["--image"], ["--image", "--read-only"], ["--image", "-v"], ["--image", "a b"], ["--image", "x;rm"], ["--image", ""]]) {
      expect(parseArgs(bad), JSON.stringify(bad)).toEqual({ ok: false, reason: "image_needs_a_reference" });
    }
    for (const flag of ["--dev", "--both", "--skip-build"]) expect(parseArgs(["--image", "i:1", flag])).toEqual({ ok: false, reason: "image_runs_only_the_image" });
    expect(parseArgs(["--image", "i:1", "--base", "http://localhost:1"])).toEqual({ ok: false, reason: "image_runs_only_the_image" });
  });

  it("knows an image reference from a flag or a command", () => {
    for (const ok of ["aireport", "aireport:local", "a/b/c:1.2-x_y", "host:5000/repo@sha256:0123abc"]) expect(isImageReference(ok), ok).toBe(true);
    for (const bad of ["", "-v", "--rm", "a b", "a;b", "a$(x)", "a\nb", undefined, 5, "x".repeat(300)]) expect(isImageReference(bad), String(bad)).toBe(false);
  });

  it("runs the container the way the platform will: read-only, no capability, no new privilege, loopback only, settings from a file", () => {
    const args = dockerRunArgs({ image: "aireport:local", name: "smoke-ab12", port: 41234, envFile: "/tmp/x/container.env" });
    expect(args.slice(0, 4)).toEqual(["run", "--rm", "--name", "smoke-ab12"]);
    expect(args).toContain("--read-only");
    expect(args[args.indexOf("--cap-drop") + 1]).toBe("ALL");
    expect(args[args.indexOf("--security-opt") + 1]).toBe("no-new-privileges");
    expect(args[args.indexOf("-p") + 1]).toBe(`127.0.0.1:41234:${CONTAINER_PORT}`);
    expect(args[args.indexOf("--env-file") + 1]).toBe("/tmp/x/container.env");
    expect(args[args.indexOf("--memory") + 1]).toBe("1g");
    expect(args.filter((a) => a === "--tmpfs")).toHaveLength(2);
    expect(args.at(-1)).toBe("aireport:local");
    expect(args).not.toContain("--env");
    expect(args).not.toContain("-e");
    expect(args).not.toContain("--privileged");
    expect(CONTAINER_PORT).toBe(3000);
  });

  it("writes NAME=value lines, and refuses a name or value that could break out of its line", () => {
    expect(envFileText({ A_B: "1", C: "x=y" })).toBe("A_B=1\nC=x=y\n");
    for (const env of [{ lower: "1" }, { "A B": "1" }, { A: "x\ny" }, { A: "x\ry" }, { A: "x\0y" }, { "1A": "x" }] as Record<string, string>[]) expect(() => envFileText(env), JSON.stringify(env)).toThrow("env_file_refused");
  });

  it("writes the container's settings file readable by its owner only, also over an existing looser file", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-test-"));
    try {
      const file = path.join(dir, "container.env");
      writePrivateFile(file, "A=1\n");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      fs.chmodSync(file, 0o644);
      writePrivateFile(file, "A=2\n");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(file, "utf8")).toBe("A=2\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finds the first built script or stylesheet a page refers to", () => {
    expect(findStaticAssetPath('<script src="/_next/static/chunks/abc123.js" async></script>')).toBe("/_next/static/chunks/abc123.js");
    expect(findStaticAssetPath('<link rel="stylesheet" href="/_next/static/css/x.css?dpl=1"/>')).toBe("/_next/static/css/x.css");
    expect(findStaticAssetPath('<img src="/logo.png"><script src="/_next/static/a.js"></script><script src="/_next/static/b.js"></script>')).toBe("/_next/static/a.js");
    for (const none of ["", "<p>hi</p>", '<script src="/other/a.js"></script>', '<script src="/_next/static/a.map"></script>', '<script src="https://evil.example/_next/static/a.js"></script>']) {
      expect(findStaticAssetPath(none), none).toBeNull();
    }
  });
});

describe("the image-only check i1", () => {
  const HTML = '<html><script src="/_next/static/chunks/0cz1d0mv5g.js"></script></html>';
  const run = async (answers: { login?: Response | Error; asset?: Response | Error }) => {
    const lines: string[] = [];
    const calls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      const path = new URL(String(input)).pathname;
      calls.push(path);
      const a = path === "/login" ? answers.login : answers.asset;
      if (a instanceof Error) throw a;
      return a ?? new Response("", { status: 404 });
    }) as typeof fetch;
    const results = await runImageChecks({ base: ORIGIN, fetchImpl, log: (l) => lines.push(l) });
    return { results, lines, calls };
  };
  const js = () => new Response("console.log(1)", { status: 200, headers: { "content-type": "application/javascript" } });

  it("passes when the page's own asset is served, and prints a fixed label, never the asset's hashed name", async () => {
    const r = await run({ login: new Response(HTML, { status: 200 }), asset: js() });
    expect(r.results).toEqual([{ id: "i1", ok: true, reason: undefined }]);
    expect(r.lines).toEqual(["PASS i1 GET /_next/static/<asset> -> 200"]);
    expect(r.calls).toEqual(["/login", "/_next/static/chunks/0cz1d0mv5g.js"]);
  });

  const cases: [string, Parameters<typeof run>[0], string][] = [
    ["a page that refers to no built asset", { login: new Response("<p>blank</p>", { status: 200 }) }, "body_mismatch"],
    ["a page that does not answer 200", { login: new Response(HTML, { status: 500 }) }, "unexpected_status"],
    ["an asset the container does not serve (the .next/static copy forgotten)", { login: new Response(HTML, { status: 200 }), asset: new Response("nope", { status: 404 }) }, "unexpected_status"],
    ["an empty asset", { login: new Response(HTML, { status: 200 }), asset: new Response("", { status: 200, headers: { "content-type": "application/javascript" } }) }, "body_mismatch"],
    ["an asset of the wrong type", { login: new Response(HTML, { status: 200 }), asset: new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }) }, "body_mismatch"],
    ["no answer", { login: new Error("socket postgres://u:pw@h/db") }, "no_response"],
  ];
  for (const [name, answers, reason] of cases) {
    it(`fails on ${name}`, async () => {
      const r = await run(answers);
      expect(r.results[0]).toMatchObject({ id: "i1", ok: false, reason });
      expect(r.lines[0].startsWith("FAIL i1")).toBe(true);
      expect(r.lines.join("\n")).not.toContain("postgres");
    });
  }

  it("adds one check to the count in runSmoke, also in a read-only run, and a failing i1 turns the run red", async () => {
    const app = fakeApp({
      extra: ({ path }) =>
        path === "/login" ? new Response(HTML, { status: 200 }) : path.startsWith("/_next/static/") ? js() : undefined,
    });
    const lines: string[] = [];
    const ok = await runSmoke({ base: ORIGIN, rng: seededRng(11), runId: "r1", fetchImpl: app.fetchImpl, log: (l) => lines.push(l), image: true });
    expect(IMAGE_CHECK_COUNT).toBe(1);
    expect(ok.results).toHaveLength(29);
    expect(lines[0]).toBe(`smoke: 29 checks against ${ORIGIN}`);
    expect(ok.exitCode).toBe(0);
    const readOnly = await runSmoke({ base: ORIGIN, rng: seededRng(11), runId: "r1", fetchImpl: app.fetchImpl, log: () => undefined, image: true, readOnly: true });
    expect(readOnly.results).toHaveLength(8);
    const broken = fakeApp({ extra: ({ path }) => (path === "/login" ? new Response("<p>blank</p>", { status: 200 }) : undefined) });
    const red = await runSmoke({ base: ORIGIN, rng: seededRng(11), runId: "r1", fetchImpl: broken.fetchImpl, log: () => undefined, image: true });
    expect(red.exitCode).toBe(1);
    expect(red.problems.join("\n")).toContain("check_failed: i1 (body_mismatch)");
  });

  it("a normal run has no i1", async () => {
    const app = fakeApp();
    const r = await runSmoke({ base: ORIGIN, rng: seededRng(11), runId: "r1", fetchImpl: app.fetchImpl, log: () => undefined });
    expect(r.results.map((x) => x.id)).not.toContain("i1");
  });
});

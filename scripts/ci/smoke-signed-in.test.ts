import { describe, expect, it } from "vitest";
import { createMasker } from "./smoke-lib.mjs";
import {
  ACCOUNT_TEXT,
  PASSWORD_ONLY_STATUS,
  SIGNED_IN_COUNT,
  SIGNED_IN_IDS,
  isEmptyClientList,
  isRevokedPageAnswer,
  parseEnableBody,
  runSignedIn,
} from "./smoke-signed-in.mjs";
import { FAKE_BACKUP_CODES, FAKE_EMAIL, FAKE_PASSWORD, fakeAuth, type Break } from "./fake-auth";

// No database, no network, no server: this runs in the required `checks` job against a fake of the real app's signed-in
// behaviour (scripts/ci/fake-auth.ts, written from what the first real run saw).

const ORIGIN = "http://localhost:4000";
const HOP = "198.51.100.77";
const CLOCK = () => 1_700_000_000_000;

type Masker = ((t: string) => string) & { add: (...v: (string | undefined)[]) => void };

function setup(mutation?: Break, over: Partial<Parameters<typeof runSignedIn>[0]> = {}) {
  const auth = fakeAuth({ break: mutation, clock: CLOCK });
  const lines: string[] = [];
  const known = new Set<string>();
  const real = createMasker([]);
  const mask = Object.assign((t: string) => real(t), {
    add: (...values: (string | undefined)[]) => {
      for (const v of values) if (v) known.add(v);
      real.add(...values);
    },
  }) as Masker;
  const calls: { method: string; path: string; headers: Headers; body?: string; redirect?: RequestRedirect; signal?: AbortSignal | null }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname, headers: new Headers(init?.headers), body: init?.body as string | undefined, redirect: init?.redirect, signal: init?.signal });
    return auth.fetchImpl(input, init);
  }) as typeof fetch;
  const run = () =>
    runSignedIn({
      base: ORIGIN,
      origin: ORIGIN,
      hop: HOP,
      credentials: { email: FAKE_EMAIL, password: FAKE_PASSWORD },
      mask,
      log: (line) => lines.push(line),
      fetchImpl,
      countSessions: auth.countSessions,
      now: CLOCK,
      ...over,
    });
  return { auth, lines, known, mask, calls, run };
}

const byId = (results: { id: string; ok: boolean; reason?: string }[]) => Object.fromEntries(results.map((r) => [r.id, r]));

describe("the signed-in path against an app that behaves", () => {
  it("runs twelve checks in order and all pass", async () => {
    const t = setup();
    const results = await t.run();
    expect(results.map((r) => r.id)).toEqual([...SIGNED_IN_IDS]);
    expect(SIGNED_IN_COUNT).toBe(12);
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(t.lines).toHaveLength(12);
    expect(t.lines.every((l) => l.startsWith("PASS s"))).toBe(true);
  });

  it("sends the app's own Origin and the run's own hop on every request, JSON only where there is a body", async () => {
    const t = setup();
    await t.run();
    expect(t.calls.length).toBe(11); // twelve checks, the last is a database count
    for (const c of t.calls) {
      expect(c.headers.get("origin")).toBe(ORIGIN);
      expect(c.headers.get("x-forwarded-for")).toBe(HOP);
      expect(c.headers.get("content-type") !== null).toBe(c.method === "POST");
    }
  });

  it("never follows a redirect and gives every request a timeout", async () => {
    const t = setup();
    await t.run();
    expect(t.calls.every((c) => c.redirect === "manual" && c.signal instanceof AbortSignal)).toBe(true);
  });

  it("walks the real sequence: password only, then the code, then the complete session, then sign-out, then the old cookie", async () => {
    const t = setup();
    await t.run();
    expect(t.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "POST /api/auth/sign-in/email",
      "GET /api/me",
      "POST /api/auth/two-factor/enable",
      "POST /api/auth/two-factor/verify-totp",
      "GET /account",
      "GET /api/clients",
      "GET /api/reports/00000000-0000-4000-8000-00000000a5c1/generation",
      "POST /api/reports/00000000-0000-4000-8000-00000000a5c1/sections/00000000-0000-4000-8000-00000000a5c1/generate",
      "POST /api/auth/sign-out",
      "GET /api/clients",
      "GET /account",
    ]);
    const cookie = (i: number) => t.calls[i].headers.get("cookie");
    expect(cookie(0)).toBeNull(); // sign-in carries no cookie
    expect(cookie(1)).toBe(cookie(2)); // the password-only session
    expect(cookie(4)).not.toBe(cookie(1)); // verify-totp replaced it
    expect(cookie(6)).toBe(cookie(4)); // the generation routes are asked with the complete session
    expect(cookie(7)).toBe(cookie(4));
    expect(cookie(9)).toBe(cookie(4)); // the OLD cookie is replayed after sign-out
    expect(cookie(10)).toBe(cookie(4));
  });

  it("pins the password-only answer to 401, the ONE real answer", () => {
    expect(PASSWORD_ONLY_STATUS).toBe(401);
  });
});

describe("every check goes red for its own reason (mutations of the app)", () => {
  const cases: { name: string; mutation: Break; red: string[]; reasons: Record<string, string>; skipped?: string[] }[] = [
    { name: "sign-in refused", mutation: "sign_in_refused", red: ["s01"], reasons: { s01: "unexpected_status" }, skipped: ["s02", "s03", "s04", "s05", "s06", "s11", "s12", "s07", "s08", "s09", "s10"] },
    { name: "a password-only session is accepted by a signed-in route", mutation: "password_only_accepted", red: ["s02"], reasons: { s02: "unexpected_status" } },
    { name: "enrollment answers a body without a secret", mutation: "enable_bad_body", red: ["s03"], reasons: { s03: "body_mismatch" }, skipped: ["s04", "s05", "s06", "s11", "s12", "s07", "s08", "s09", "s10"] },
    { name: "the first code is refused", mutation: "verify_refused", red: ["s04"], reasons: { s04: "unexpected_status" }, skipped: ["s05", "s06", "s11", "s12", "s07", "s08", "s09", "s10"] },
    { name: "the signed-in page loses the owner's text", mutation: "account_without_owner_text", red: ["s05"], reasons: { s05: "body_mismatch" } },
    { name: "the client list answers 500", mutation: "clients_500", red: ["s06"], reasons: { s06: "server_error" } },
    { name: "a new practice sees someone else's clients", mutation: "clients_not_empty", red: ["s06"], reasons: { s06: "body_mismatch" } },
    { name: "the generation status route answers 200 for a report that does not exist", mutation: "generation_status_200", red: ["s11"], reasons: { s11: "unexpected_status" } },
    { name: "the generate route answers 500 for a report that does not exist", mutation: "generate_500", red: ["s12"], reasons: { s12: "server_error" } },
    { name: "sign-out does not revoke the session", mutation: "sign_out_does_not_revoke", red: ["s08", "s09", "s10"], reasons: { s08: "unexpected_status", s09: "body_mismatch", s10: "session_still_stored" } },
    { name: "a revoked cookie still gets the owner's page", mutation: "stale_page_shows_owner", red: ["s09"], reasons: { s09: "body_mismatch" } },
    { name: "a revoked cookie gets a page with no redirect", mutation: "stale_page_no_redirect", red: ["s09"], reasons: { s09: "body_mismatch" } },
  ];
  for (const c of cases) {
    it(`${c.name}: ${[...c.red, ...(c.skipped ?? [])].join(", ")} fail, the rest pass, and always twelve results`, async () => {
      const t = setup(c.mutation);
      const results = await t.run();
      expect(results).toHaveLength(12);
      const r = byId(results);
      const failing = results.filter((x) => !x.ok).map((x) => x.id);
      expect(failing).toEqual([...c.red, ...(c.skipped ?? [])]);
      for (const [id, reason] of Object.entries(c.reasons)) expect(r[id].reason).toBe(reason);
      for (const id of c.skipped ?? []) expect(r[id].reason).toBe("skipped_after_failure");
    });
  }

  it("a skipped step sends no request", async () => {
    const t = setup("sign_in_refused");
    await t.run();
    expect(t.calls).toHaveLength(1);
  });

  it("a request that gets no answer is a failed check with a fixed reason", async () => {
    const t = setup(undefined, { fetchImpl: (async () => Promise.reject(new Error("socket postgres://u:pw@h/db"))) as typeof fetch });
    const results = await t.run();
    expect(byId(results).s01).toEqual({ id: "s01", ok: false, reason: "no_response" });
    expect(t.lines.join("\n")).not.toContain("postgres");
  });

  it("a server that died stops the run: fewer than twelve results, which the count guard turns into a failure", async () => {
    let calls = 0;
    const t = setup(undefined, { isAlive: () => ++calls <= 3 });
    const results = await t.run();
    expect(results.length).toBeLessThan(SIGNED_IN_COUNT);
  });

  it("a session count that cannot be read is a failure and prints no error text", async () => {
    const t = setup(undefined, {
      countSessions: async () => {
        throw new Error("password authentication failed postgres://u:pw@h/db");
      },
    });
    const results = await t.run();
    expect(byId(results).s10).toEqual({ id: "s10", ok: false, reason: "session_still_stored" });
    expect(t.lines.join("\n")).not.toContain("postgres");
    expect(t.lines.join("\n")).not.toContain("authentication");
  });

  it("no database to count in means the last check is not sent, never passed", async () => {
    const t = setup(undefined, { countSessions: undefined });
    const results = await t.run();
    expect(byId(results).s10.reason).toBe("skipped_after_failure");
  });
});

describe("what a failure prints", () => {
  it("is one fixed line per check: id, method, path, status, the expectation and a reason code", async () => {
    const t = setup("clients_500");
    await t.run();
    expect(t.lines.find((l) => l.startsWith("FAIL"))).toBe("FAIL s06 GET /api/clients -> 500 (expected 200) [server_error]");
  });

  it("prints the made-up report id as a fixed label, never the id (the masker would turn the path into ***)", async () => {
    const t = setup();
    await t.run();
    expect(t.lines).toContain("PASS s11 GET /api/reports/<made-up id>/generation -> 404");
    expect(t.lines).toContain("PASS s12 POST /api/reports/<made-up id>/sections/<made-up id>/generate -> 404");
    expect(t.lines.join("\n")).not.toContain("00000000-0000-4000");
    const failed = setup("generation_status_200");
    await failed.run();
    expect(failed.lines.find((l) => l.startsWith("FAIL s11"))).toBe("FAIL s11 GET /api/reports/<made-up id>/generation -> 200 (expected 404) [unexpected_status]");
  });

  it("shows no body, cookie, code, password, secret or backup code, in a green run or in every red one", async () => {
    const mutations: (Break | undefined)[] = [undefined, "sign_in_refused", "password_only_accepted", "enable_bad_body", "verify_refused", "account_without_owner_text", "clients_500", "clients_not_empty", "generation_status_200", "generate_500", "sign_out_does_not_revoke", "stale_page_shows_owner", "stale_page_no_redirect"];
    for (const m of mutations) {
      const t = setup(m);
      await t.run();
      const text = t.lines.join("\n");
      const s = t.auth.secrets();
      for (const leak of [s.password, s.secret, ...s.backupCodes, ...s.codes, ...s.cookies, FAKE_EMAIL]) expect(text, `mutation ${m}`).not.toContain(leak);
      expect(text).not.toMatch(/<p>|NEXT_REDIRECT|set-cookie/i);
    }
  });
});

describe("everything the run learns is masked BEFORE the next line can be printed", () => {
  it("checks the ordering on one run: at every printed line, all secrets met so far are already known to the masker", async () => {
    const auth = fakeAuth({ clock: CLOCK });
    const known = new Set<string>();
    const real = createMasker([]);
    const mask = Object.assign((x: string) => real(x), {
      add: (...v: (string | undefined)[]) => {
        for (const x of v) if (x) known.add(x);
        real.add(...v);
      },
    });
    let checked = 0;
    await runSignedIn({
      base: ORIGIN, origin: ORIGIN, hop: HOP, credentials: { email: FAKE_EMAIL, password: FAKE_PASSWORD }, mask,
      fetchImpl: auth.fetchImpl, countSessions: auth.countSessions, now: CLOCK,
      log: (line) => {
        const s = auth.secrets();
        expect(known.has(FAKE_PASSWORD)).toBe(true);
        for (const cookie of s.cookies) expect(known.has(cookie), `${line}: a cookie was not masked yet`).toBe(true);
        const id = /^(?:PASS|FAIL) (s\d\d)/.exec(line)?.[1] ?? "";
        if (id >= "s03") {
          expect(known.has(s.secret)).toBe(true);
          for (const b of FAKE_BACKUP_CODES) expect(known.has(b)).toBe(true);
        }
        if (id >= "s04") for (const code of s.codes) expect(known.has(code)).toBe(true);
        checked++;
      },
    });
    expect(checked).toBe(12);
  });

  it("a masker that has met them hides all of them wherever they appear", async () => {
    const t = setup();
    await t.run();
    const s = t.auth.secrets();
    const leaked = `pw ${s.password} secret ${s.secret} codes ${s.backupCodes.join(" ")} ${s.codes.join(" ")} cookies ${s.cookies.join(" ")}`;
    const out = t.mask(leaked);
    for (const v of [s.password, s.secret, ...s.backupCodes, ...s.codes, ...s.cookies]) expect(out).not.toContain(v);
  });

  it("learns nothing it is not told: the masker keeps working for later additions and longest first", () => {
    const m = createMasker(["abcd"]);
    m.add("abcdefgh");
    expect(m("x abcdefgh y abcd")).toBe("x *** y ***");
  });

  it("does not hide our own fixed lowercase paths, but still hides a token with a digit or a capital", () => {
    const m = createMasker([]);
    expect(m("POST /api/auth/two-factor/verify-totp -> 200")).toBe("POST /api/auth/two-factor/verify-totp -> 200");
    expect(m(`t ${"aB3".repeat(12)}`)).toBe("t ***");
    expect(m(`t ${"a1".repeat(24)}`)).toBe("t ***");
  });
});

describe("the pure parts", () => {
  it("reads the secret and backup codes from the enrollment body, and only from a body of that shape", () => {
    const body = JSON.stringify({ totpURI: "otpauth://totp/x:y?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=x", backupCodes: ["a", "b", 3] });
    expect(parseEnableBody(body)).toEqual({ secret: "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP", backupCodes: ["a", "b"] });
    for (const bad of ["", "{}", "[]", "null", "not json", JSON.stringify({ totpURI: 5 }), JSON.stringify({ totpURI: "not a uri" }), JSON.stringify({ totpURI: "otpauth://totp/x?issuer=x" }), JSON.stringify({ totpURI: "otpauth://totp/x?secret=short" }), JSON.stringify({ totpURI: "otpauth://totp/x?secret=lowercase0123456789lowercase0123" })]) {
      expect(parseEnableBody(bad), bad).toBeNull();
    }
  });

  it("an empty list is the only good answer for a new practice", () => {
    expect(isEmptyClientList(JSON.stringify({ data: [] }))).toBe(true);
    for (const bad of ["", "{}", JSON.stringify({ data: [{}] }), JSON.stringify({ data: {} }), "nope"]) expect(isEmptyClientList(bad), bad).toBe(false);
  });

  it("the signed-in page text is matched the way React renders it, with or without the comment markers", () => {
    expect(ACCOUNT_TEXT.test("<p>You are signed in as <!-- -->owner<!-- -->.</p>")).toBe(true);
    expect(ACCOUNT_TEXT.test("You are signed in as owner.")).toBe(true);
    expect(ACCOUNT_TEXT.test("You are signed in as associate.")).toBe(false);
  });

  it("a revoked cookie's page answer: a 307 to /login, or a 200 with the streamed redirect, and never the owner's text", () => {
    const stream = 'x"digest":"NEXT_REDIRECT;replace;/login;307;"';
    expect(isRevokedPageAnswer({ status: 307, location: `${ORIGIN}/login`, text: "" })).toBe(true);
    expect(isRevokedPageAnswer({ status: 307, location: "/login", text: "" })).toBe(true);
    expect(isRevokedPageAnswer({ status: 307, location: "/elsewhere", text: "" })).toBe(false);
    expect(isRevokedPageAnswer({ status: 307, location: null, text: "" })).toBe(false);
    expect(isRevokedPageAnswer({ status: 200, location: null, text: `Loading… ${stream}` })).toBe(true);
    expect(isRevokedPageAnswer({ status: 200, location: null, text: "Loading…" })).toBe(false);
    expect(isRevokedPageAnswer({ status: 200, location: null, text: `You are signed in as <!-- -->owner ${stream}` })).toBe(false);
    expect(isRevokedPageAnswer({ status: 500, location: null, text: stream })).toBe(false);
    expect(isRevokedPageAnswer({ status: null, text: "" })).toBe(false);
    expect(isRevokedPageAnswer({ status: 200, location: null, text: "x NEXT_REDIRECT;replace;/somewhere-else;307;" })).toBe(false);
  });
});

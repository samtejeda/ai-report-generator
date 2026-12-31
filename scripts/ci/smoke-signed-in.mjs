// The signed-in half of the smoke test (scripts/ci/smoke.mjs): a real sign-in with the authenticator code against
// the built server, four authenticated requests, a sign-out, and proof that the session is gone. Twelve checks, ids
// s01 to s12 (s11 and s12 were added later and run before the sign-out, so their ids are not in run order), run
// after the 28 public checks and counted with them.
//
// WHY: the public checks never hold a session, so a break that only shows once someone is signed in (the #139 kind:
// every request answers 500, or a wrapper that rejects a real cookie, or a sign-out that does not revoke) would pass.
//
// THE PUBLIC LOG RULES (the Actions log of this repository is public):
//   - Nothing printed holds a response body, a cookie, a code, a password, a secret or an address. A line is
//     "PASS|FAIL <id> <method> <path> -> <status> (expected ...) [<fixed reason code>]" and nothing else.
//   - Every secret the run learns (the one-time password comes in with `credentials`; the authenticator secret and the
//     backup codes arrive in the response of `two-factor/enable`; the code; every cookie value) is handed to
//     `mask.add` the moment it exists, BEFORE the next line can be printed. Bodies are read into memory, checked,
//     and dropped; they are never logged. Nothing is written to a file or to $GITHUB_ENV.
//   - Reason codes are a fixed set: no_response, server_error, unexpected_status, unexpected_redirect,
//     body_mismatch, skipped_after_failure, session_still_stored.
//
// Pure of I/O except the injected `fetchImpl` and `countSessions`, so scripts/ci/smoke.test.ts runs all of it in the
// required `checks` job against a fake server. Plain Node, no dependencies.
import { applySetCookies, cookieHeader, describeExpectation, GENERATION_PROBE_ID, matchExpectation } from "./smoke-lib.mjs";
import { totpCode } from "./totp.mjs";

/** In the order they run: s11 and s12 (async generation, added after the first ten) go before the sign-out. */
export const SIGNED_IN_IDS = ["s01", "s02", "s03", "s04", "s05", "s06", "s11", "s12", "s07", "s08", "s09", "s10"];
export const SIGNED_IN_COUNT = SIGNED_IN_IDS.length;

export const SIGN_IN_PATH = "/api/auth/sign-in/email";
export const ENABLE_PATH = "/api/auth/two-factor/enable";
export const VERIFY_PATH = "/api/auth/two-factor/verify-totp";
export const SIGN_OUT_PATH = "/api/auth/sign-out";
/** What a password-only session gets from a signed-in route. Pinned exactly from the first real run (2026-12-03): 401. */
export const PASSWORD_ONLY_STATUS = 401;
/** React puts `<!-- -->` between the words and the variable in server-rendered text. */
export const ACCOUNT_TEXT = /signed in as(?:\s|<!--\s*-->)+owner/;

/**
 * `two-factor/enable` answers `{ totpURI, backupCodes }`. Returns the secret and the codes, or null when the body is
 * not that shape. The values are RAW: the caller masks them before anything is printed.
 * @returns {{ secret: string, backupCodes: string[] } | null}
 */
export function parseEnableBody(text) {
  try {
    const body = JSON.parse(text);
    if (!body || typeof body.totpURI !== "string") return null;
    const secret = new URL(body.totpURI).searchParams.get("secret");
    if (!secret || !/^[A-Z2-7]{16,}=*$/.test(secret)) return null;
    const backupCodes = Array.isArray(body.backupCodes) ? body.backupCodes.filter((c) => typeof c === "string") : [];
    return { secret, backupCodes };
  } catch {
    return null;
  }
}

/** The redirect Next streams into a page when `requireSession()` redirects after the page shell was already sent. */
export const REDIRECT_DIGEST = /NEXT_REDIRECT;(?:replace|push);\/login;307;/;

/**
 * What a page must answer to a REVOKED cookie. The proxy only checks that a cookie exists, so the request reaches the
 * page; `/account` flushes its shell inside Suspense before `requireSession()` finds the session gone, so Next answers
 * 200 with "Loading..." and streams the redirect to /login into the body (first real run, 2026-12-03: no owner text,
 * digest NEXT_REDIRECT;replace;/login;307). A 307 to /login is the same guarantee. What must never happen is the
 * owner's content, so that is the check: no owner text, and a redirect to /login either way.
 */
export function isRevokedPageAnswer({ status, location, text }) {
  if (ACCOUNT_TEXT.test(text)) return false;
  if (status === 307) {
    try {
      return new URL(location ?? "", "http://smoke.invalid").pathname === "/login";
    } catch {
      return false;
    }
  }
  return status === 200 && REDIRECT_DIGEST.test(text);
}

/** The fixed 404 of a route for a report that does not exist: `{ error: { code: "not_found" } }`. Any other 404 (a missing route) is not this. */
export function isNotFoundAnswer(text) {
  try {
    return JSON.parse(text)?.error?.code === "not_found";
  } catch {
    return false;
  }
}

/** `GET /api/clients` of a brand-new practice answers `{ data: [] , ...}`: the real read ran and sees nothing. */
export function isEmptyClientList(text) {
  try {
    const body = JSON.parse(text);
    return Array.isArray(body?.data) && body.data.length === 0;
  } catch {
    return false;
  }
}

/**
 * @param {{
 *   base: string, origin: string, hop: string, credentials: { email: string, password: string },
 *   mask: { add: (...values: (string | undefined)[]) => void },
 *   log: (line: string) => void, fetchImpl?: typeof fetch, timeoutMs?: number,
 *   isAlive?: () => boolean, countSessions?: () => Promise<number>, now?: () => number,
 * }} io
 * @returns {Promise<{ id: string, ok: boolean, reason?: string }[]>} one result per step that ran (all twelve unless the server died)
 */
export async function runSignedIn(io) {
  const { base, origin, hop, credentials, mask, log } = io;
  const fetchImpl = io.fetchImpl ?? fetch;
  const timeoutMs = io.timeoutMs ?? 60_000;
  const isAlive = io.isAlive ?? (() => true);
  const now = io.now ?? Date.now;
  const results = [];

  mask.add(credentials.password);

  /** One request. Never throws. The body comes back as text for an in-memory check and is never printed. */
  async function send({ method, path, jar, body }) {
    const headers = { origin, "user-agent": "smoke-test", "x-forwarded-for": hop };
    if (body !== undefined) headers["content-type"] = "application/json";
    if (jar && jar.size > 0) headers.cookie = cookieHeader(jar);
    try {
      const res = await fetchImpl(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text().catch(() => "");
      const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
      return { status: res.status, location: res.headers.get("location"), text, setCookies };
    } catch {
      return { status: null, location: null, text: "", setCookies: [] };
    }
  }

  /** Learn a jar's values: from here on they are masked. */
  const learn = (/** @type {Map<string,string>} */ jar) => mask.add(...jar.values());

  /** `shown` is what the log line prints instead of the path (a made-up UUID would be masked to `***` as a token-like string). */
  function record(id, method, path, expect, observed, bodyOk = true, shown = path) {
    const verdict = matchExpectation(expect, observed);
    const ok = verdict.ok && bodyOk;
    const reason = verdict.ok ? (bodyOk ? undefined : "body_mismatch") : verdict.reason;
    const answer = observed.status === null ? "no response" : String(observed.status);
    log(
      ok
        ? `PASS ${id} ${method} ${shown} -> ${answer}`
        : `FAIL ${id} ${method} ${shown} -> ${answer} (expected ${describeExpectation(expect)}) [${reason}]`,
    );
    results.push({ id, ok, reason });
    return ok;
  }

  function skip(id, method, path, expect, shown = path) {
    log(`FAIL ${id} ${method} ${shown} -> not sent (expected ${describeExpectation(expect)}) [skipped_after_failure]`);
    results.push({ id, ok: false, reason: "skipped_after_failure" });
  }

  /** Runs a step unless an earlier one it needs failed, or the server died (the missing results are a count failure). */
  async function step(id, method, path, expect, needs, run, shown = path) {
    if (!isAlive()) return false;
    if (!needs) {
      skip(id, method, path, expect, shown);
      return false;
    }
    return run();
  }

  let jar = new Map();
  let secret = null;
  let signedIn = false; // s04 passed: a complete session existed
  let stale = new Map();

  // s01: password sign-in with the one-time password. The server answers with a password-only session.
  const s01 = await step("s01", "POST", SIGN_IN_PATH, { status: 200 }, true, async () => {
    const r = await send({ method: "POST", path: SIGN_IN_PATH, body: { email: credentials.email, password: credentials.password } });
    jar = applySetCookies(jar, r.setCookies);
    learn(jar);
    return record("s01", "POST", SIGN_IN_PATH, { status: 200 }, r, jar.size > 0);
  });

  // s02: that password-only session must NOT reach a signed-in route (MFA is required for every role).
  await step("s02", "GET", "/api/me", { status: PASSWORD_ONLY_STATUS }, s01, async () => {
    const r = await send({ method: "GET", path: "/api/me", jar });
    return record("s02", "GET", "/api/me", { status: PASSWORD_ONLY_STATUS }, r);
  });

  // s03: enroll the authenticator. The secret and the backup codes are in the response: masked before anything else.
  const s03 = await step("s03", "POST", ENABLE_PATH, { status: 200 }, s01, async () => {
    const r = await send({ method: "POST", path: ENABLE_PATH, jar, body: { password: credentials.password } });
    jar = applySetCookies(jar, r.setCookies);
    learn(jar);
    const parsed = r.status === 200 ? parseEnableBody(r.text) : null;
    if (parsed) {
      secret = parsed.secret;
      mask.add(parsed.secret, ...parsed.backupCodes);
    }
    return record("s03", "POST", ENABLE_PATH, { status: 200 }, r, parsed !== null);
  });

  // s04: the first code. The session is complete from here.
  const s04 = await step("s04", "POST", VERIFY_PATH, { status: 200 }, s03 && secret !== null, async () => {
    const code = totpCode(secret, now());
    mask.add(code);
    const r = await send({ method: "POST", path: VERIFY_PATH, jar, body: { code } });
    jar = applySetCookies(jar, r.setCookies);
    learn(jar);
    const ok = record("s04", "POST", VERIFY_PATH, { status: 200 }, r, jar.size > 0);
    if (ok) {
      signedIn = true;
      stale = new Map(jar); // kept to replay after sign-out
    }
    return ok;
  });

  // s05: a signed-in page renders for the owner.
  await step("s05", "GET", "/account", { status: 200 }, s04, async () => {
    const r = await send({ method: "GET", path: "/account", jar });
    return record("s05", "GET", "/account", { status: 200 }, r, ACCOUNT_TEXT.test(r.text));
  });

  // s06: one real read through the tenant path as the least-privilege role: a new practice has no clients.
  await step("s06", "GET", "/api/clients", { status: 200 }, s04, async () => {
    const r = await send({ method: "GET", path: "/api/clients", jar });
    return record("s06", "GET", "/api/clients", { status: 200 }, r, isEmptyClientList(r.text));
  });

  // s11: the async-generation status route, signed in, for a report that does not exist: the fixed 404 of the real handler
  // (guard, session, role, tenant read all ran). Works with GENERATION_ASYNC on or off.
  const statusPath = `/api/reports/${GENERATION_PROBE_ID}/generation`;
  const STATUS_SHOWN = "/api/reports/<made-up id>/generation";
  await step("s11", "GET", statusPath, { status: 404 }, s04, async () => {
    const r = await send({ method: "GET", path: statusPath, jar });
    return record("s11", "GET", statusPath, { status: 404 }, r, isNotFoundAnswer(r.text), STATUS_SHOWN);
  }, STATUS_SHOWN);

  // s12: the generate route, signed in, for a report that does not exist: 404 through the whole route (own origin, session,
  // role, the flag branch of the running server, the data layer), whichever way GENERATION_ASYNC is set. Nothing is
  // created: the report is not visible, so no job, no model call and no audit row of a start.
  const generatePath = `/api/reports/${GENERATION_PROBE_ID}/sections/${GENERATION_PROBE_ID}/generate`;
  const GENERATE_SHOWN = "/api/reports/<made-up id>/sections/<made-up id>/generate";
  await step("s12", "POST", generatePath, { status: 404 }, s04, async () => {
    const r = await send({ method: "POST", path: generatePath, jar, body: {} });
    return record("s12", "POST", generatePath, { status: 404 }, r, isNotFoundAnswer(r.text), GENERATE_SHOWN);
  }, GENERATE_SHOWN);

  // s07: sign out.
  await step("s07", "POST", SIGN_OUT_PATH, { status: 200 }, s04, async () => {
    const r = await send({ method: "POST", path: SIGN_OUT_PATH, jar, body: {} });
    jar = applySetCookies(jar, r.setCookies);
    return record("s07", "POST", SIGN_OUT_PATH, { status: 200 }, r);
  });

  // s08 and s09: the OLD cookie, replayed: the server must have revoked the session, not only told the browser to forget it.
  await step("s08", "GET", "/api/clients", { status: 401 }, s04, async () => {
    const r = await send({ method: "GET", path: "/api/clients", jar: stale });
    return record("s08", "GET", "/api/clients", { status: 401 }, r);
  });
  await step("s09", "GET", "/account", { status: [200, 307] }, s04, async () => {
    const r = await send({ method: "GET", path: "/account", jar: stale });
    return record("s09", "GET", "/account", { status: [200, 307] }, r, isRevokedPageAnswer(r));
  });

  // s10: the database agrees: no session row is left for this person.
  await step("s10", "DB", "auth_sessions", { status: 0 }, signedIn && typeof io.countSessions === "function", async () => {
    let count = null;
    try {
      count = await io.countSessions();
    } catch {
      count = null; // never print the error text: a driver error can carry a connection string
    }
    const ok = count === 0;
    const answer = count === null ? "no answer" : String(count);
    log(ok ? `PASS s10 DB auth_sessions for the smoke user -> ${answer}` : `FAIL s10 DB auth_sessions for the smoke user -> ${answer} (expected 0) [session_still_stored]`);
    results.push({ id: "s10", ok, reason: ok ? undefined : "session_still_stored" });
    return ok;
  });

  return results;
}

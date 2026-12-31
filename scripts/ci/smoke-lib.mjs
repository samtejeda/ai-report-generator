// Pure parts of the smoke test of the built app (scripts/ci/smoke.mjs): the request manifest as data,
// cookie parsing, the server-log scanner, the 5xx rule, expectation matching, masking and argument
// parsing. No I/O, no environment, no network, so scripts/ci/smoke.test.ts runs all of it in the
// required `checks` job. Plain Node, no dependencies.
//
// WHY THIS EXISTS: #139 shipped a 500 on every /api/auth POST under `next dev` while every test passed,
// because nothing ever ran the real server. The smoke test starts the real server and sends real requests.
//
// The log of a CI run is public. Nothing here formats a request body, a response body, a header value
// or a server-log line without going through `mask`, and the default output is fixed messages only.

/** Next prints this before an error it caught while serving a request. */
export const ERROR_MARKER = "⨯";

/**
 * Whole server-log lines (trimmed, compared exactly) that are allowed to match a scanner rule. Empty on
 * purpose: an entry must be an exact string, listed in the PR with the line that triggered it and the reason.
 * @type {readonly string[]}
 */
export const LOG_EXEMPTIONS = [];

/** The scanner's rules, first match wins. A line that matches none is fine. */
const LOG_RULES = [
  ["error_marker", (line) => line.includes(ERROR_MARKER)],
  ["unhandled", (line) => line.includes("Unhandled")],
  ["uncaught_exception", (line) => line.includes("uncaughtException")],
  ["error_prefix", (line) => /Error:/.test(line)],
  ["stack_frame", (line) => /^\s+at\s+\S/.test(line)],
];

/**
 * @param {string} text the server's output
 * @param {readonly string[]} [exemptions]
 * @returns {{ line: number, category: string, text: string }[]} the offending lines (text is RAW: mask before printing)
 */
export function scanServerLog(text, exemptions = LOG_EXEMPTIONS) {
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (exemptions.includes(raw.trim())) continue;
    const rule = LOG_RULES.find(([, matches]) => matches(raw));
    if (rule) findings.push({ line: i + 1, category: rule[0], text: raw });
  }
  return findings;
}

/** The 5xx rule: a server error is never an acceptable answer, whatever a check expects. */
export function isServerError(status) {
  return Number.isInteger(status) && status >= 500 && status <= 599;
}

/**
 * @typedef {{ status?: number | number[], location?: string }} Expectation
 * @typedef {{ status: number | null, location?: string | null }} Observed
 * @returns {{ ok: boolean, reason?: string }} reason is a fixed code, never response content
 */
export function matchExpectation(/** @type {Expectation} */ expect, /** @type {Observed} */ observed) {
  if (observed.status === null || observed.status === undefined) return { ok: false, reason: "no_response" };
  if (isServerError(observed.status)) return { ok: false, reason: "server_error" };
  const allowed = expect.status === undefined ? [] : Array.isArray(expect.status) ? expect.status : [expect.status];
  if (allowed.length > 0 && !allowed.includes(observed.status)) return { ok: false, reason: "unexpected_status" };
  if (expect.location !== undefined) {
    let path = null;
    try {
      path = observed.location ? new URL(observed.location, "http://smoke.invalid").pathname : null;
    } catch {
      path = null;
    }
    if (path !== expect.location) return { ok: false, reason: "unexpected_redirect" };
  }
  return { ok: true };
}

/** "expected 401" / "expected 401 or 429" / "expected 307 to /login", for a failure line. Fixed text from the manifest. */
export function describeExpectation(/** @type {Expectation} */ expect) {
  const allowed = expect.status === undefined ? [] : Array.isArray(expect.status) ? expect.status : [expect.status];
  const status = allowed.length ? allowed.join(" or ") : "any non-5xx";
  return expect.location ? `${status} to ${expect.location}` : status;
}

// ---- cookies ---------------------------------------------------------------------------------------

/**
 * One Set-Cookie header. Returns null for something that is not a cookie.
 * @returns {{ name: string, value: string, secure: boolean, httpOnly: boolean, maxAge: number | null, expires: number | null } | null}
 */
export function parseSetCookie(header) {
  const parts = String(header).split(";");
  const first = parts.shift() ?? "";
  const eq = first.indexOf("=");
  if (eq < 1) return null;
  const cookie = { name: first.slice(0, eq).trim(), value: first.slice(eq + 1).trim(), secure: false, httpOnly: false, maxAge: null, expires: null };
  for (const part of parts) {
    const [rawKey, ...rest] = part.split("=");
    const key = rawKey.trim().toLowerCase();
    const value = rest.join("=").trim();
    if (key === "secure") cookie.secure = true;
    else if (key === "httponly") cookie.httpOnly = true;
    else if (key === "max-age" && /^-?\d+$/.test(value)) cookie.maxAge = Number(value);
    else if (key === "expires" && !Number.isNaN(Date.parse(value))) cookie.expires = Date.parse(value);
  }
  return cookie;
}

/**
 * Applies the Set-Cookie headers of one response to a cookie map (name -> value), the way a browser jar would
 * for the one origin under test: an expired, zero-lifetime or emptied cookie is removed, and a `Secure` or
 * `__Secure-` cookie is KEPT even though the smoke test talks plain http to localhost (browsers do the same for
 * localhost; a missing cookie here would turn a real sign-in failure into a confusing one).
 * @returns {Map<string, string>} a new map
 */
export function applySetCookies(/** @type {Map<string, string>} */ jar, /** @type {string[]} */ headers, now = Date.now()) {
  const next = new Map(jar);
  for (const header of headers) {
    const cookie = parseSetCookie(header);
    if (!cookie) continue;
    const dead =
      cookie.value === "" || (cookie.maxAge !== null && cookie.maxAge <= 0) || (cookie.expires !== null && cookie.expires <= now);
    if (dead) next.delete(cookie.name);
    else next.set(cookie.name, cookie.value);
  }
  return next;
}

export function cookieHeader(/** @type {Map<string, string>} */ jar) {
  return [...jar].map(([name, value]) => `${name}=${value}`).join("; ");
}

// ---- masking ---------------------------------------------------------------------------------------

/**
 * A function that hides every given secret value, any database URL, and any long token-like string. Used on
 * everything that could reach the public Actions log. Longest secret first, so one that contains another is hidden whole.
 * @param {readonly (string | undefined)[]} secrets
 */
export function createMasker(secrets) {
  /** @type {string[]} */
  let known = [];
  /** Learn more secrets later (the signed-in checks meet an authenticator secret and cookies mid-run). Longest first, so one that contains another is hidden whole. */
  const add = (/** @type {(string | undefined)[]} */ ...values) => {
    known = [...new Set([...known, ...values.filter((s) => typeof s === "string" && s.length >= 4)])].sort((a, b) => b.length - a.length);
  };
  add(...secrets);
  const mask = (/** @type {string} */ text) => {
    let out = String(text);
    for (const secret of known) out = out.split(secret).join("***");
    out = out.replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, "postgres://***");
    // A long run with at least one digit or capital letter: a token, never one of our own fixed lowercase paths
    // such as /api/auth/two-factor/verify-totp (32 characters, no digit, no capital).
    out = out.replace(/(?=[A-Za-z0-9+/_=-]*[A-Z0-9])[A-Za-z0-9+/_=-]{32,}/g, "***");
    return out;
  };
  mask.add = add;
  return mask;
}

// ---- the request manifest --------------------------------------------------------------------------

export const SIGN_IN_PATH = "/api/auth/sign-in/email";
export const SIGN_OUT_PATH = "/api/auth/sign-out";
/** A report id that exists nowhere (a made-up UUID): the generation status route must refuse it the same way whoever asks. */
export const GENERATION_PROBE_ID = "00000000-0000-4000-8000-00000000a5c1";
/** Failed sign-ins one client address may make in a window before the limit answers 429 (RATE_LIMITS.signIn.max in lib/auth/config.ts). */
export const SIGN_IN_LIMIT = 10;
const FOREIGN_ORIGIN = "https://smoke-other-site.invalid";
const JUNK_BODY = "{not json";

/**
 * Real "last hops" for one run: documentation-range addresses (RFC 5737 and 3849, never routable), a different
 * one per check group and random per run, so a re-run inside the 15-minute rate-limit window starts clean and
 * one group cannot use up another's allowance.
 * @param {() => number} [rng] returns a number in [0, 1)
 */
export function makeHops(rng = Math.random) {
  const used = new Set();
  const v4 = (/** @type {string} */ prefix) => {
    for (;;) {
      const ip = `${prefix}.${1 + Math.floor(rng() * 253)}`;
      if (!used.has(ip)) {
        used.add(ip);
        return ip;
      }
    }
  };
  return {
    wrongPassword: v4("198.51.100"),
    signOut: v4("198.51.100"),
    crossSite: v4("203.0.113"),
    burst: v4("203.0.113"),
    emptyEntry: v4("203.0.113"),
    longHeader: v4("198.51.100"),
    ipv6: `2001:db8::${(1 + Math.floor(rng() * 0xfffe)).toString(16)}`,
    // Last: added after the others so a fixed rng keeps giving them the same addresses. The signed-in checks send
    // about five requests from it (sign-in, enable, verify): well inside the 10-per-15-minutes limits.
    signedIn: v4("198.51.100"),
  };
}

/**
 * @typedef {{
 *   id: string, group: "read" | "write", method: "GET" | "POST", path: string, label?: string,
 *   headers?: Record<string, string>, body?: string, expect: Expectation, note: string
 * }} Check
 */

/**
 * Every request of one run, in order, as data. `ctx.origin` is the server's own origin (the Origin header of a
 * same-site POST); `ctx.runId` makes the made-up address unique; `ctx.hops` is from `makeHops`.
 * The runner executes exactly this list and fails the run if it did fewer checks (see `evaluateRun`).
 * @param {{ origin: string, runId: string, hops: ReturnType<typeof makeHops> }} ctx
 * @returns {Check[]}
 */
export function buildManifest(ctx) {
  const { origin, runId, hops } = ctx;
  const json = { "content-type": "application/json" };
  const post = (/** @type {string} */ hop, /** @type {Record<string,string>} */ extra = {}) => ({
    origin,
    "user-agent": "smoke-test",
    "x-forwarded-for": hop,
    ...extra,
  });
  const signInBody = JSON.stringify({ email: `smoke-${runId}@example.invalid`, password: "not-the-password-0123" });
  // A forged first entry and a forged private header: the server must count the LAST hop only.
  const forged = (/** @type {number} */ n) => ({
    "x-forwarded-for": `192.0.2.${n}, ${hops.burst}`,
    "x-resolved-client-ip": `192.0.2.${100 + n}`,
  });
  /** @type {Check[]} */
  const checks = [
    // (d) read-only
    { id: "d1", group: "read", method: "GET", path: "/api/live", expect: { status: 200 }, note: "liveness" },
    { id: "d2", group: "read", method: "GET", path: "/api/health", expect: { status: 200 }, note: "database reachable" },
    { id: "d3", group: "read", method: "GET", path: "/api/clients", expect: { status: 401 }, note: "no cookie is refused" },
    { id: "d4", group: "read", method: "GET", path: "/login", expect: { status: 200 }, note: "public page renders" },
    { id: "d5", group: "read", method: "GET", path: "/account", expect: { status: 307, location: "/login" }, note: "no cookie goes to sign-in" },
    { id: "d6", group: "read", method: "GET", path: `/api/reports/${GENERATION_PROBE_ID}/generation`, label: "/api/reports/<made-up id>/generation", expect: { status: 401 }, note: "async generation status: no cookie is refused" },
    // (a) wrong password, made-up address
    {
      id: "a1", group: "write", method: "POST", path: SIGN_IN_PATH, headers: { ...json, ...post(hops.wrongPassword) },
      body: signInBody, expect: { status: 401 }, note: "wrong password for a made-up address",
    },
    // (b) sign-out with no session. Pinned to what the first real run answered (2026-12-01, next start and next dev alike):
  // no body 200, JSON content type with an empty body 400, {} 200, junk 400. Exact on purpose: a change is noticed.
    { id: "b1", group: "write", method: "POST", path: SIGN_OUT_PATH, headers: post(hops.signOut), expect: { status: 200 }, note: "no session, no body" },
    {
      id: "b2", group: "write", method: "POST", path: SIGN_OUT_PATH, headers: { ...json, ...post(hops.signOut) },
      expect: { status: 400 }, note: "no session, JSON content type, empty body",
    },
    {
      id: "b3", group: "write", method: "POST", path: SIGN_OUT_PATH, headers: { ...json, ...post(hops.signOut) },
      body: "{}", expect: { status: 200 }, note: "no session, {}",
    },
    {
      id: "b4", group: "write", method: "POST", path: SIGN_OUT_PATH, headers: { ...json, ...post(hops.signOut) },
      body: JUNK_BODY, expect: { status: 400 }, note: "no session, junk body",
    },
    // (b2) the origin check and the allow-list
    {
      id: "x1", group: "write", method: "POST", path: SIGN_IN_PATH, headers: { ...json, ...post(hops.crossSite, { origin: FOREIGN_ORIGIN }) },
      body: signInBody, expect: { status: 403 }, note: "cross-site Origin on sign-in",
    },
    {
      id: "x2", group: "write", method: "POST", path: "/api/auth/sign-up/email", headers: { ...json, ...post(hops.crossSite) },
      body: "{}", expect: { status: 404 }, note: "sign-up is not on the allow-list",
    },
    { id: "x3", group: "read", method: "GET", path: "/api/auth/get-session", headers: post(hops.crossSite), expect: { status: 404 }, note: "get-session is not on the allow-list" },
  ];
  // (c) the trusted last hop: SIGN_IN_LIMIT answers of 401, then 429, every request with a different forged first entry.
  for (let n = 1; n <= SIGN_IN_LIMIT + 1; n++) {
    checks.push({
      id: `c${String(n).padStart(2, "0")}`, group: "write", method: "POST", path: SIGN_IN_PATH,
      headers: { ...json, ...post(hops.burst, forged(n)) }, body: signInBody,
      expect: { status: n <= SIGN_IN_LIMIT ? 401 : 429 }, note: `forged first entry ${n} of ${SIGN_IN_LIMIT + 1}, one real last hop`,
    });
  }
  // (c) malformed forwarded headers answer cleanly. An empty or oversize header has no usable address (one shared
  // bucket, so a 429 is also a clean answer); an IPv6 last hop is a normal address with its own allowance.
  const long = `${"192.0.2.1, ".repeat(250)}${hops.longHeader}`;
  checks.push(
    {
      id: "m1", group: "write", method: "POST", path: SIGN_IN_PATH,
      headers: { ...json, ...post(`192.0.2.50, ${hops.emptyEntry}, `) }, body: signInBody, expect: { status: [401, 429] }, note: "trailing empty entry",
    },
    {
      id: "m2", group: "write", method: "POST", path: SIGN_IN_PATH,
      headers: { ...json, ...post(long) }, body: signInBody, expect: { status: [401, 429] }, note: "forwarded header over 2 KB",
    },
    {
      id: "m3", group: "write", method: "POST", path: SIGN_IN_PATH,
      headers: { ...json, ...post(`192.0.2.60, ${hops.ipv6}`) }, body: signInBody, expect: { status: 401 }, note: "IPv6 last hop",
    },
  );
  return checks;
}

/** The checks one run executes: all of them, or only the read-only ones. */
export function selectChecks(/** @type {Check[]} */ manifest, readOnly) {
  return readOnly ? manifest.filter((c) => c.group === "read") : manifest;
}

// ---- the run's verdict -----------------------------------------------------------------------------

/**
 * @param {{
 *   expectedCount: number,
 *   results: { id: string, ok: boolean, reason?: string }[],
 *   logFindings: { line: number, category: string }[],
 *   serverExit: { code: number | null, signal: string | null } | null,
 * }} run
 * @returns {{ exitCode: number, problems: string[] }} problems are fixed texts
 */
export function evaluateRun(run) {
  const problems = [];
  if (run.results.length !== run.expectedCount) problems.push(`count_mismatch: ran ${run.results.length} checks, manifest lists ${run.expectedCount}`);
  for (const r of run.results) if (!r.ok) problems.push(`check_failed: ${r.id} (${r.reason ?? "failed"})`);
  for (const f of run.logFindings) problems.push(`server_log: line ${f.line} (${f.category})`);
  if (run.serverExit) problems.push(`server_exited_early: code ${run.serverExit.code ?? "none"}, signal ${run.serverExit.signal ?? "none"}`);
  return { exitCode: problems.length ? 1 : 0, problems };
}

// ---- command line ----------------------------------------------------------------------------------

/** localhost, 127.0.0.1 and ::1 only. */
export function isLocalBase(rawUrl) {
  try {
    const { hostname, protocol } = new URL(rawUrl);
    return (protocol === "http:" || protocol === "https:") && ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname);
  } catch {
    return false;
  }
}

/**
 * The writing checks (sign-in attempts, the rate-limit burst) are only ever sent to this machine. Anything else
 * may be read only. A base that does not parse is refused too.
 * @returns {{ ok: true, origin: string } | { ok: false, reason: string }}
 */
export function checkBase(rawUrl, readOnly) {
  let origin;
  try {
    origin = new URL(rawUrl).origin;
  } catch {
    return { ok: false, reason: "base_unparseable" };
  }
  if (origin === "null") return { ok: false, reason: "base_unparseable" };
  if (!isLocalBase(rawUrl) && !readOnly) return { ok: false, reason: "remote_base_requires_read_only" };
  return { ok: true, origin };
}

/** An image reference `docker run` accepts (repository, optional tag or digest). No space, and never a leading dash: it must not be readable as a flag. */
export function isImageReference(ref) {
  return typeof ref === "string" && /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/.test(ref);
}

/** The port the server listens on inside the image (Dockerfile: PORT=3000). */
export const CONTAINER_PORT = 3000;

/**
 * `docker run` arguments for the smoke test of an image: the way the platform will run it, not a friendlier way. A read-only
 * root filesystem (only /tmp and Next's cache directory are writable, both memory-backed), no Linux capability, no new
 * privilege, a process and memory limit (the staging task is 1 GB), the container's port published on 127.0.0.1 only, and the
 * environment from a file (a value on the command line would sit in the process list). `--rm` removes the container when it stops.
 * @param {{ image: string, name: string, port: number, envFile: string }} io
 */
export function dockerRunArgs({ image, name, port, envFile }) {
  return [
    "run", "--rm", "--name", name,
    "--read-only", "--tmpfs", "/tmp", "--tmpfs", "/app/.next/cache:rw,uid=10001,gid=10001",
    "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512", "--memory", "1g",
    "-p", `127.0.0.1:${port}:${CONTAINER_PORT}`,
    "--env-file", envFile,
    image,
  ];
}

/** The text of a docker `--env-file`: NAME=value lines. A name or value that could break out of its line is refused. */
export function envFileText(/** @type {Record<string, string>} */ env) {
  const lines = [];
  for (const [key, value] of Object.entries(env)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key) || /[\r\n\0]/.test(String(value))) throw new Error("env_file_refused");
    lines.push(`${key}=${value}`);
  }
  return `${lines.join("\n")}\n`;
}

/** The image-only check (i1): the built page's own script or stylesheet is served by the container. */
export const IMAGE_CHECK_COUNT = 1;

/**
 * The first `/_next/static/...` script or stylesheet a page refers to, or null. A standalone image that forgot to copy
 * `.next/static` serves every page and no asset: the page answers 200 and the app is blank, which no other check sees.
 * @param {string} html
 */
export function findStaticAssetPath(html) {
  const match = /(?:src|href)="(\/_next\/static\/[^"?#]+\.(?:js|css))(?:\?[^"]*)?"/.exec(String(html));
  return match ? match[1] : null;
}

/**
 * @returns {{ ok: true, options: { dev: boolean, both: boolean, skipBuild: boolean, readOnly: boolean, base: string | null, image: string | null } } | { ok: false, reason: string }}
 */
export function parseArgs(/** @type {string[]} */ argv) {
  const options = { dev: false, both: false, skipBuild: false, readOnly: false, base: null, image: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dev") options.dev = true;
    else if (arg === "--both") options.both = true;
    else if (arg === "--skip-build") options.skipBuild = true;
    else if (arg === "--read-only") options.readOnly = true;
    else if (arg === "--base") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) return { ok: false, reason: "base_needs_a_url" };
      options.base = value;
    } else if (arg === "--image") {
      const value = argv[++i];
      if (!value || !isImageReference(value)) return { ok: false, reason: "image_needs_a_reference" };
      options.image = value;
    } else return { ok: false, reason: "unknown_argument" };
  }
  if (options.dev && options.both) return { ok: false, reason: "dev_and_both_conflict" };
  if (options.base && (options.dev || options.both || options.skipBuild)) return { ok: false, reason: "base_runs_no_server" };
  if (options.image && (options.dev || options.both || options.skipBuild || options.base)) return { ok: false, reason: "image_runs_only_the_image" };
  return { ok: true, options };
}

// ---- the dev-database guard ------------------------------------------------------------------------

/** "ep-abc-123-pooler.us-east-2.aws.neon.tech" -> "ep-abc-123": the compute endpoint, the same for a pooled and a direct URL. */
export function endpointId(rawUrl) {
  try {
    return new URL(rawUrl).hostname.split(".")[0].replace(/-pooler$/, "") || null;
  } catch {
    return null;
  }
}

/**
 * True when the smoke test's database is the same Neon endpoint as a DATABASE_URL or DATABASE_URL_UNPOOLED line in the
 * given .env.local text (the shared `dev` database). The smoke test refuses to run then: it writes (roles, rate-limit
 * and audit rows) and is for the scratch `test` branch only.
 */
export function pointsAtDevDatabase(testUrl, envLocalText) {
  const test = endpointId(testUrl);
  if (!test) return false;
  for (const line of String(envLocalText).split(/\r?\n/)) {
    const match = /^\s*(?:export\s+)?DATABASE_URL(?:_UNPOOLED)?\s*=\s*["']?([^"'\s#]+)/.exec(line);
    if (match && endpointId(match[1]) === test) return true;
  }
  return false;
}

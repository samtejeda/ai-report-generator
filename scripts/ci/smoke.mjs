// Smoke test of the BUILT app: starts the real server (`next start` after a build, and/or `next dev`) and sends
// real requests to it, because #139 shipped a 500 on every /api/auth POST under `next dev` while every test
// passed (nothing had run the real server). Plain Node 24, no dependency. Request list and rules: smoke-lib.mjs.
//
// Usage (npm run smoke -- <flags>):
//   (none)                   build, start `next start` on a free port, run every check
//   --dev                    the `npx next dev -p <port>` pass only (no build)
//   --both                   build, the `next start` pass, then the `next dev` pass
//   --skip-build             reuse the existing .next build
//   --image <ref>            run the container image <ref> (docker run, the way the platform runs it: read-only root,
//                            no capabilities, 1 GB) instead of `next start`, and add the image-only check i1; builds nothing
//   --base <url>             run against a server that is already up (starts nothing; a local server needs
//                            TRUSTED_PROXY_HOPS=1); a non-local base needs --read-only
//   --read-only              only the checks that change nothing (GET requests)
//
// Needs, in the gitignored .env.test.local (the same scratch Neon `test` branch the integration suites use):
// TEST_DATABASE_URL (owner login of that branch) and TEST_APP_ROLE_PASSWORD (32+ hex characters). It creates or
// updates two login roles there (app_runtime_smoke, auth_runtime_smoke, members of app_runtime and auth_runtime,
// like the integration harness does), starts the server with those two least-privilege URLs only (never the owner
// URL), and leaves a few rate-limit and audit rows behind (audit_log is append-only: nothing deletes them).
// It refuses a database that is the `dev` endpoint named in .env.local. Never run it while another session's
// integration suite is using the scratch branch. Synthetic data only.
//
// Besides the public checks it runs the SIGNED-IN path (scripts/ci/smoke-signed-in.mjs, checks s01 to s10): per pass it
// creates one synthetic practice and owner with the owner credential (scripts/bootstrap-owner.mjs, the same code Sam uses
// for a real practice; the one-time password stays in memory), enrolls an authenticator through the real endpoints, signs
// in with a code, makes two authenticated requests, signs out, and checks the session is gone. Each local run leaves one
// practice, one user and a few audit rows on the scratch branch (audit_log is append-only; the last-owner trigger keeps
// the user); a CI branch is deleted with the run. Not in a --read-only or --base run.
//
// The output of a CI run is PUBLIC: this prints fixed messages only (check id, method, path, status), and every
// printed line goes through the masker. Server and build output go to files, never to the console.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  buildManifest,
  checkBase,
  createMasker,
  describeExpectation,
  dockerRunArgs,
  envFileText,
  evaluateRun,
  makeHops,
  matchExpectation,
  parseArgs,
  pointsAtDevDatabase,
  findStaticAssetPath,
  IMAGE_CHECK_COUNT,
  scanServerLog,
  selectChecks,
} from "./smoke-lib.mjs";
import { runSignedIn, SIGNED_IN_COUNT } from "./smoke-signed-in.mjs";

export const REQUEST_TIMEOUT_MS = 60_000;
/** The one warm-up request may wait longer than a check: a cold Neon branch can take a while to wake up. */
export const WARMUP_TIMEOUT_MS = 120_000;
const START_READY_TIMEOUT_MS = 90_000;
const DEV_READY_TIMEOUT_MS = 240_000;
/** A broken server logs the same error per request: print the first few and a count, not hundreds of lines. */
const MAX_PROBLEM_LINES = 15;
const MAX_EXCERPTS = 5;
const APP_ROLE = "app_runtime_smoke";
const AUTH_ROLE = "auth_runtime_smoke";

/**
 * Sends the checks one after another and returns one result per check. A check that gets no answer is a failure.
 * @param {{
 *   base: string, checks: import("./smoke-lib.mjs").Check[], fetchImpl?: typeof fetch,
 *   log: (line: string) => void, isAlive?: () => boolean, timeoutMs?: number,
 * }} io
 */
export async function runChecks({ base, checks, fetchImpl = fetch, log, isAlive = () => true, timeoutMs = REQUEST_TIMEOUT_MS }) {
  const results = [];
  for (const check of checks) {
    if (!isAlive()) break; // the server died: the missing checks are counted as a failure below
    let observed = { status: null, location: null };
    try {
      const res = await fetchImpl(`${base}${check.path}`, {
        method: check.method,
        headers: check.headers,
        body: check.body,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      observed = { status: res.status, location: res.headers.get("location") };
      await res.arrayBuffer().catch(() => undefined); // read and drop: a body is never printed
    } catch {
      // no answer: stays status null
    }
    const verdict = matchExpectation(check.expect, observed);
    const answer = observed.status === null ? "no response" : String(observed.status);
    log(
      verdict.ok
        ? `PASS ${check.id} ${check.method} ${check.label ?? check.path} -> ${answer}`
        : `FAIL ${check.id} ${check.method} ${check.label ?? check.path} -> ${answer} (expected ${describeExpectation(check.expect)}) [${verdict.reason}]`,
    );
    results.push({ id: check.id, ok: verdict.ok, reason: verdict.reason });
  }
  return results;
}

/**
 * The image-only check, id i1: a page of the container refers to a script or stylesheet under /_next/static/, and the
 * container serves it (200, not empty, a script or stylesheet content type). A standalone image that forgot to copy
 * `.next/static` answers every page with 200 and serves no asset, so the app is blank and no public check notices.
 * Prints a fixed label for the asset (its real name is a content hash), never a body.
 * @param {{ base: string, fetchImpl?: typeof fetch, log: (line: string) => void, timeoutMs?: number }} io
 * @returns {Promise<{ id: string, ok: boolean, reason?: string }[]>}
 */
export async function runImageChecks({ base, fetchImpl = fetch, log, timeoutMs = REQUEST_TIMEOUT_MS }) {
  let status = null;
  let reason;
  try {
    const page = await fetchImpl(`${base}/login`, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    const html = await page.text().catch(() => "");
    const assetPath = page.status === 200 ? findStaticAssetPath(html) : null;
    if (assetPath === null) {
      status = page.status;
      reason = page.status === 200 ? "body_mismatch" : "unexpected_status";
    } else {
      const asset = await fetchImpl(`${base}${assetPath}`, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
      status = asset.status;
      const bytes = (await asset.arrayBuffer().catch(() => new ArrayBuffer(0))).byteLength;
      const type = asset.headers.get("content-type") ?? "";
      if (status !== 200) reason = "unexpected_status";
      else if (bytes === 0 || !/javascript|css/.test(type)) reason = "body_mismatch";
    }
  } catch {
    status = null;
    reason = "no_response";
  }
  const ok = reason === undefined;
  const answer = status === null ? "no response" : String(status);
  log(ok ? `PASS i1 GET /_next/static/<asset> -> ${answer}` : `FAIL i1 GET /_next/static/<asset> -> ${answer} (expected 200, a script or stylesheet) [${reason}]`);
  return [{ id: "i1", ok, reason }];
}

/**
 * One request before the manifest, so a cold database (a fresh Neon branch, its compute starting) is paid for here
 * and not by the first real check, which would then time out at 60 s for a reason that is not a bug. `GET /api/health`
 * reaches the database. It is NOT a check: it adds nothing to the verdict or the count of 27, and it never throws
 * (a server that does not answer is judged by the checks and the server log, as before). Prints one fixed line with
 * the status and the time, so a run says how long the first request took.
 * @param {{ base: string, fetchImpl?: typeof fetch, log: (line: string) => void, label: string, timeoutMs?: number, clock?: () => number }} io
 * @returns {Promise<{ status: number | null, ms: number }>}
 */
export async function warmUp({ base, fetchImpl = fetch, log, label, timeoutMs = WARMUP_TIMEOUT_MS, clock = () => performance.now() }) {
  const started = clock();
  let status = null;
  try {
    const res = await fetchImpl(`${base}/api/health`, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    status = res.status;
    await res.arrayBuffer().catch(() => undefined);
  } catch {
    // no answer: reported below, judged by the checks
  }
  const ms = Math.max(0, Math.round(clock() - started));
  log(`${label}: warm-up GET /api/health -> ${status === null ? "no response" : status} in ${ms} ms (not a check)`);
  return { status, ms };
}

/**
 * One pass against one base URL: refuse an unsafe base, run the manifest, scan the server log, give a verdict.
 * `finish` is called after the checks (stop the server, then hand back its log and whether it died on its own).
 * @param {{
 *   base: string, readOnly?: boolean, label?: string, fetchImpl?: typeof fetch, rng?: () => number, runId?: string,
 *   log?: (line: string) => void, mask?: (text: string) => string, showExcerpts?: boolean,
 *   isAlive?: () => boolean, finish?: () => Promise<{ logText: string, serverExit: { code: number | null, signal: string | null } | null }>,
 *   timeoutMs?: number, warmUpTimeoutMs?: number, clock?: () => number,
 *   signedIn?: { credentials: { email: string, password: string }, countSessions?: () => Promise<number>, now?: () => number },
 *   image?: boolean,
 * }} io
 * @returns {Promise<{ exitCode: number, problems: string[], results: { id: string, ok: boolean }[] }>}
 */
export async function runSmoke(io) {
  const log = io.log ?? console.log;
  // The signed-in checks add the secrets they meet to the masker as they meet them, so it must be one that can learn.
  const mask = typeof io.mask?.add === "function" ? io.mask : Object.assign(io.mask ?? ((t) => t), { add: () => undefined });
  const say = (line) => log(mask(line));
  const label = io.label ?? "smoke";
  const readOnly = Boolean(io.readOnly);
  const base = checkBase(io.base, readOnly);
  if (!base.ok) {
    say(`${label}: REFUSED (${base.reason})`);
    return { exitCode: 2, problems: [base.reason], results: [] };
  }
  const runId = io.runId ?? randomBytes(4).toString("hex");
  const hops = makeHops(io.rng);
  const manifest = selectChecks(buildManifest({ origin: base.origin, runId, hops }), readOnly);
  // The signed-in checks write (sign-in, enrollment, sign-out) and need a database: never in a read-only run.
  const signedIn = readOnly ? undefined : io.signedIn;
  // The image-only check reads one page and one asset: no write, so it also runs in a read-only pass.
  const imageChecks = Boolean(io.image);
  const expectedCount = manifest.length + (imageChecks ? IMAGE_CHECK_COUNT : 0) + (signedIn ? SIGNED_IN_COUNT : 0);
  say(`${label}: ${expectedCount} checks against ${base.origin}${readOnly ? " (read-only)" : ""}`);
  await warmUp({ base: base.origin, fetchImpl: io.fetchImpl, log: say, label, clock: io.clock, timeoutMs: io.warmUpTimeoutMs });
  const results = await runChecks({ base: base.origin, checks: manifest, fetchImpl: io.fetchImpl, log: say, isAlive: io.isAlive, timeoutMs: io.timeoutMs });
  if (imageChecks) results.push(...(await runImageChecks({ base: base.origin, fetchImpl: io.fetchImpl, log: say, timeoutMs: io.timeoutMs })));
  if (signedIn) {
    results.push(
      ...(await runSignedIn({
        base: base.origin, origin: base.origin, hop: hops.signedIn, credentials: signedIn.credentials, mask, log: say,
        fetchImpl: io.fetchImpl, timeoutMs: io.timeoutMs, isAlive: io.isAlive, countSessions: signedIn.countSessions, now: signedIn.now,
      })),
    );
  }
  const { logText, serverExit } = io.finish ? await io.finish() : { logText: "", serverExit: null };
  const findings = scanServerLog(logText);
  const verdict = evaluateRun({ expectedCount, results, logFindings: findings, serverExit });
  for (const problem of verdict.problems.slice(0, MAX_PROBLEM_LINES)) say(`PROBLEM ${problem}`);
  if (verdict.problems.length > MAX_PROBLEM_LINES) say(`PROBLEM (and ${verdict.problems.length - MAX_PROBLEM_LINES} more not shown)`);
  if (io.showExcerpts) for (const f of findings.slice(0, MAX_EXCERPTS)) say(`  server log line ${f.line} (${f.category}): ${mask(f.text).trim().slice(0, 200)}`);
  say(`${label}: ${verdict.exitCode === 0 ? "PASSED" : "FAILED"} (${results.filter((r) => r.ok).length} of ${expectedCount} checks ok, ${findings.length} server log findings)`);
  return { exitCode: verdict.exitCode, problems: verdict.problems, results };
}

// ---- everything below starts processes and touches the scratch database: not unit-tested ------------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = /** @type {net.AddressInfo} */ (server.address());
      server.close(() => resolve(port));
    });
  });
}

/** A login role for the smoke server, same shape as the integration harness. The password is validated hex, so it is safe in the statement. */
async function ensureRole(pool, name, group, password) {
  const exists = await pool.query("select 1 from pg_roles where rolname = $1", [name]);
  const verb = exists.rows.length ? "ALTER ROLE" : "CREATE ROLE";
  const tail = exists.rows.length ? "" : ` IN ROLE ${group}`;
  await pool.query(`${verb} ${name} LOGIN PASSWORD '${password}'${tail}`);
}

function roleUrl(ownerUrl, name, password) {
  const url = new URL(ownerUrl);
  url.username = name;
  url.password = password;
  return url.toString();
}

/** A clean environment for a child: the few variables a process needs to run, plus ours. No inherited secrets. */
function childEnv(extra) {
  const env = {};
  for (const key of ["PATH", "HOME", "TMPDIR", "LANG", "USER", "SHELL"]) if (process.env[key] !== undefined) env[key] = process.env[key];
  return { ...env, ...extra };
}

function killGroup(child, signal) {
  try {
    if (child.pid) process.kill(-child.pid, signal);
  } catch {
    // already gone
  }
}

function startServer({ mode, port, env, logFile, cwd }) {
  const fd = fs.openSync(logFile, "a");
  const args = ["--no-install", "next", mode === "dev" ? "dev" : "start", "-p", String(port)];
  const child = spawn("npx", args, { cwd, env, detached: true, stdio: ["ignore", fd, fd] });
  const state = { exit: /** @type {{ code: number | null, signal: string | null } | null} */ (null) };
  child.on("exit", (code, signal) => {
    state.exit = { code, signal };
  });
  child.on("error", () => {
    state.exit = { code: null, signal: "spawn_error" };
  });
  const doStop = async () => {
    const early = state.exit;
    if (!early) {
      killGroup(child, "SIGTERM");
      for (let i = 0; i < 50 && !state.exit; i++) await sleep(100);
      if (!state.exit) killGroup(child, "SIGKILL");
    }
    fs.closeSync(fd);
    return early;
  };
  /** Idempotent: the first call stops the server and returns how it had ended on its own (null if it was still running). */
  let stopped = null;
  const stop = () => (stopped ??= doStop());
  return { child, state, stop };
}

/** A file only its owner can read or write (the container's settings hold the role URLs for the length of one run). */
export function writePrivateFile(file, text) {
  fs.writeFileSync(file, text, { mode: 0o600 });
  fs.chmodSync(file, 0o600); // an existing file keeps its old mode through writeFileSync
}

/** Starts the container image the way startServer starts `next start`. Stopping it is `docker stop` (SIGTERM, then SIGKILL after the grace period). */
function startContainer({ image, name, port, envFile, logFile }) {
  const fd = fs.openSync(logFile, "a");
  const child = spawn("docker", dockerRunArgs({ image, name, port, envFile }), { stdio: ["ignore", fd, fd] });
  const state = { exit: /** @type {{ code: number | null, signal: string | null } | null} */ (null) };
  child.on("exit", (code, signal) => {
    state.exit = { code, signal };
  });
  child.on("error", () => {
    state.exit = { code: null, signal: "spawn_error" };
  });
  const doStop = async () => {
    const early = state.exit;
    if (!early) {
      spawnSync("docker", ["stop", "--time", "15", name], { stdio: "ignore" });
      for (let i = 0; i < 200 && !state.exit; i++) await sleep(100);
      if (!state.exit) spawnSync("docker", ["rm", "--force", name], { stdio: "ignore" });
    }
    fs.closeSync(fd);
    return early;
  };
  let stopped = null;
  const stop = () => (stopped ??= doStop());
  return { child, state, stop };
}

async function waitReady(base, state, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (state.exit) return "server_exited";
    try {
      const res = await fetch(`${base}/api/live`, { redirect: "manual", signal: AbortSignal.timeout(5000) });
      await res.arrayBuffer().catch(() => undefined);
      if (res.status === 200) return "ready";
    } catch {
      // not up yet
    }
    await sleep(500);
  }
  return "timeout";
}

function runToFile(command, args, { env, logFile, cwd }) {
  return new Promise((resolve) => {
    const fd = fs.openSync(logFile, "a");
    const child = spawn(command, args, { cwd, env, stdio: ["ignore", fd, fd] });
    child.on("error", () => resolve(1));
    child.on("exit", (code) => {
      fs.closeSync(fd);
      resolve(code ?? 1);
    });
  });
}

/**
 * One synthetic practice and owner for one pass, through the same code that creates a real practice. Returns what the
 * signed-in checks need, or a fixed status code when the person could not be created. The one-time password goes to
 * the masker before it is used; it is never printed, written to a file or put in the environment.
 */
async function provisionSignedIn(pool, mask) {
  const { bootstrapOwner } = await import("../bootstrap-owner.mjs");
  const id = randomBytes(4).toString("hex");
  const email = `smoke-${id}@example.invalid`;
  const out = await bootstrapOwner(pool, { org: `Smoke practice ${id}`, email, name: "Smoke Owner" }, { apply: true });
  if (out.status !== "created") return { error: String(out.status).replace(/[^a-z_]/g, "").slice(0, 40) };
  mask.add(out.temporaryPassword);
  return {
    credentials: { email, password: out.temporaryPassword },
    countSessions: async () => (await pool.query("select count(*)::int as n from auth_sessions where user_id = $1", [out.userId])).rows[0].n,
  };
}

export async function main(argv) {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    console.log(`smoke: usage error (${parsed.reason}). Flags: --dev | --both | --image <ref>, --skip-build, --base <url> [--read-only], --read-only`);
    return 2;
  }
  const o = parsed.options;
  const showExcerpts = !process.env.CI;

  // Against a server that is already up: nothing is started, no database is touched by this script.
  if (o.base) {
    const result = await runSmoke({ base: o.base, readOnly: o.readOnly, label: "smoke(base)", showExcerpts });
    return result.exitCode;
  }

  const cwd = process.cwd();
  try {
    process.loadEnvFile(path.join(cwd, ".env.test.local"));
  } catch {
    // reported below
  }
  const ownerUrl = process.env.TEST_DATABASE_URL;
  const password = process.env.TEST_APP_ROLE_PASSWORD;
  if (!ownerUrl || !password || !/^[a-f0-9]{32,}$/.test(password)) {
    console.log("smoke: NOT CONFIGURED (.env.test.local needs TEST_DATABASE_URL and TEST_APP_ROLE_PASSWORD, 32+ hex characters; see .env.example)");
    return 2;
  }
  let envLocal = "";
  try {
    envLocal = fs.readFileSync(path.join(cwd, ".env.local"), "utf8");
  } catch {
    // none next to this script
  }
  if (pointsAtDevDatabase(ownerUrl, envLocal)) {
    console.log("smoke: REFUSED (TEST_DATABASE_URL is the same database as DATABASE_URL in .env.local; the smoke test is for the scratch test branch only)");
    return 2;
  }

  const authSecret = randomBytes(24).toString("hex");
  const appUrl = roleUrl(ownerUrl, APP_ROLE, password);
  const authUrl = roleUrl(ownerUrl, AUTH_ROLE, password);
  const mask = createMasker([ownerUrl, password, appUrl, authUrl, authSecret, process.env.TEST_DATABASE_URL_UNPOOLED]);
  const say = (line) => console.log(mask(line));

  const wantImage = o.image !== null;
  const wantStart = !o.dev && !wantImage;
  const wantDev = o.dev || o.both;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "smoke-"));
  const envFor = (port) =>
    childEnv({
      DATABASE_URL: appUrl,
      AUTH_DATABASE_URL: authUrl,
      BETTER_AUTH_SECRET: authSecret,
      BETTER_AUTH_URL: `http://localhost:${port}`,
      EMAIL_TRANSPORT: "disabled",
      INFERENCE_MODE: "stub",
      // Only SMOKE_GENERATION_ASYNC=on turns the async generate route on for the pass; every other value (and none) is off.
      GENERATION_ASYNC: process.env.SMOKE_GENERATION_ASYNC === "on" ? "on" : "off",
      OLLAMA_BASE_URL: "http://localhost:11434/v1",
      TRUSTED_PROXY_HOPS: "1",
      NEXT_TELEMETRY_DISABLED: "1",
      PORT: String(port),
    });
  let active = null;
  const onSignal = () => {
    if (active) killGroup(active, "SIGKILL");
    process.exit(130);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let failed = false;
  /** The owner connection: roles, then the synthetic person of each pass and the session count. Closed at the end. */
  let ownerPool = null;
  try {
    const { Pool } = await import("@neondatabase/serverless");
    ownerPool = new Pool({ connectionString: ownerUrl });
    await ensureRole(ownerPool, APP_ROLE, "app_runtime", password);
    await ensureRole(ownerPool, AUTH_ROLE, "auth_runtime", password);
    say(`smoke: scratch database ready (roles ${APP_ROLE}, ${AUTH_ROLE})`);

    if (wantStart && !o.skipBuild) {
      say("smoke: building (next build; output goes to a file)");
      const code = await runToFile("npx", ["--no-install", "next", "build"], { env: envFor(3000), logFile: path.join(workDir, "build.log"), cwd });
      if (code !== 0) {
        say(`smoke: BUILD FAILED (exit ${code}); build output kept in ${showExcerpts ? workDir : "the runner"}`);
        return 1;
      }
    }

    const passes = [...(wantStart ? ["start"] : []), ...(wantDev ? ["dev"] : []), ...(wantImage ? ["image"] : [])];
    for (const mode of passes) {
      const port = await freePort();
      const base = `http://localhost:${port}`;
      const logFile = path.join(workDir, `server-${mode}.log`);
      const label = mode === "image" ? "smoke(container)" : `smoke(next ${mode})`;
      let server;
      if (mode === "image") {
        // The container gets its settings from a file in the work directory (mode 600, removed with it), never from the
        // command line: the same variables the server pass gets, minus the host's PATH and the port (the image sets its own).
        const hostOnly = new Set(["PATH", "HOME", "TMPDIR", "LANG", "USER", "SHELL", "PORT"]);
        const settings = Object.fromEntries(Object.entries(envFor(port)).filter(([key]) => !hostOnly.has(key)));
        const envFile = path.join(workDir, "container.env");
        writePrivateFile(envFile, envFileText(settings));
        server = startContainer({ image: o.image, name: `smoke-${randomBytes(4).toString("hex")}`, port, envFile, logFile });
      } else {
        server = startServer({ mode, port, env: envFor(port), logFile, cwd });
      }
      active = server.child;
      let result;
      try {
        const ready = await waitReady(base, server.state, mode === "dev" ? DEV_READY_TIMEOUT_MS : START_READY_TIMEOUT_MS);
        if (ready !== "ready") {
          await server.stop();
          const findings = scanServerLog(fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "");
          say(`${label}: FAILED (server did not become ready: ${ready}; ${findings.length} server log findings)`);
          if (showExcerpts) for (const f of findings.slice(0, 5)) say(`  server log line ${f.line} (${f.category}): ${mask(f.text).trim().slice(0, 200)}`);
          failed = true;
          continue;
        }
        say(`${label}: server ready on port ${port}`);
        let signedIn;
        if (!o.readOnly) {
          const person = await provisionSignedIn(ownerPool, mask);
          if (person.error) {
            say(`${label}: FAILED (the synthetic owner could not be created: ${person.error})`);
            failed = true;
            continue;
          }
          signedIn = person;
        }
        result = await runSmoke({
          base,
          readOnly: o.readOnly,
          label,
          log: console.log,
          mask,
          showExcerpts,
          signedIn,
          image: mode === "image",
          isAlive: () => server.state.exit === null,
          finish: async () => {
            const serverExit = await server.stop();
            return { logText: fs.readFileSync(logFile, "utf8"), serverExit };
          },
        });
      } finally {
        await server.stop().catch(() => undefined);
        active = null;
      }
      if (result && result.exitCode !== 0) failed = true;
    }
  } catch {
    // never print the error text: a driver error can carry a connection string
    say("smoke: ERROR (setup failed; no detail is printed because the log is public)");
    return 1;
  } finally {
    await ownerPool?.end().catch(() => undefined);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    if (!failed) fs.rmSync(workDir, { recursive: true, force: true });
    else if (showExcerpts) console.log(`smoke: server and build logs kept in ${workDir}`);
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    () => {
      console.log("smoke: ERROR (unexpected failure; no detail is printed because the log is public)");
      process.exit(1);
    },
  );
}

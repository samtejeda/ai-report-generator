// CI only: one short-lived Neon branch per CI run, so runs of different PRs never share (or queue for) a database.
//
//   node scripts/ci/neon-branch.mjs create   create `ci-run-<run id>-<attempt>[-<suffix>]` as a child of the CI
//                                            project's default branch, with a TTL; write CI_DATABASE_URL and
//                                            CI_DATABASE_HOST (this branch's own direct endpoint) to $GITHUB_ENV
//   node scripts/ci/neon-branch.mjs wait     connect to CI_DATABASE_URL until the new compute answers
//   node scripts/ci/neon-branch.mjs delete   delete this run's branch (always exits 0 unless misconfigured)
//   node scripts/ci/neon-branch.mjs sweep    delete leftover `ci-run-*` child branches older than 4 hours
//
// Two processes on purpose. `create`, `delete` and `sweep` hold NEON_API_KEY and import NO package (plain `fetch`),
// so a dependency cannot read the key. `wait` imports the database driver and holds only the new branch's URL.
//
// The API key is a Neon PROJECT-SCOPED key for the CI project (Editor on that one project: it can change and delete
// everything inside it, never another project). The project id is a secret too: the Actions log is public.
//
// Safety, independent of the reset script's own host check (which still runs and is unchanged):
//   - a branch is deleted only if its name starts with `ci-run-`, it has a parent, and it is not the default,
//     primary or protected branch (the root branch can never match);
//   - the connection URL used by the suites comes from `GET /connection_uri` for THE branch just created
//     (`pooled=false`), and its host must be exactly the host of the compute endpoint the create call returned for
//     that branch (and never a pooled host);
//   - every message is fixed text. API error bodies are never printed, only the HTTP status. Every secret value is
//     masked with `::add-mask::` before it is written anywhere.
import fs from "node:fs";
import { pathToFileURL } from "node:url";

export const API_BASE = "https://console.neon.tech/api/v2";
export const NAME_PREFIX = "ci-run-";
/**
 * Sent as `expires_at` on every branch. Neon's API reference lists the field as Early Access only while its
 * branch expiration guide describes it as generally available, and whether it is honoured on this account is NOT
 * confirmed: the hourly sweep (and the delete step) are the dependable cleanup, this is a bonus.
 */
export const TTL_SECONDS = 3 * 60 * 60;
/** The sweep deletes only branches older than this: far above the 40 minute job limit, so never a live run. */
export const SWEEP_MAX_AGE_SECONDS = 4 * 60 * 60;
export const COMPUTE_MIN_CU = 0.25;
export const COMPUTE_MAX_CU = 1;
const RETRY_DELAYS_MS = [2000, 5000, 10000];
const SLOT_WAIT_MS = 30_000;
const SLOT_WAIT_MAX_MS = 10 * 60_000;
const READY_TRIES = 12;
const READY_DELAY_MS = 15_000;

const PROJECT_ID = /^[a-z0-9-]{3,64}$/;
const API_KEY = /^[\x21-\x7e]{8,300}$/;
const DIGITS = /^[0-9]{1,20}$/;
const SUFFIX = /^[a-z]{1,8}$/;
const BRANCH_ID = /^br-[a-z0-9-]{3,64}$/;

export class Fail extends Error {}

/** @param {Record<string, string | undefined>} env @param {string} [suffix] */
export function branchName(env, suffix) {
  const run = env.GITHUB_RUN_ID ?? "";
  const attempt = env.GITHUB_RUN_ATTEMPT ?? "";
  if (!DIGITS.test(run) || !DIGITS.test(attempt)) throw new Fail("GITHUB_RUN_ID and GITHUB_RUN_ATTEMPT must be numbers");
  if (suffix !== undefined && suffix !== "" && !SUFFIX.test(suffix)) throw new Fail("the branch suffix must be 1 to 8 lowercase letters");
  return `${NAME_PREFIX}${run}-${attempt}${suffix ? `-${suffix}` : ""}`;
}

/** @param {Record<string, string | undefined>} env */
export function readApiSettings(env) {
  const key = env.NEON_API_KEY ?? "";
  const project = env.NEON_PROJECT_ID ?? "";
  if (!key) throw new Fail("NEON_API_KEY is not set");
  if (!project) throw new Fail("NEON_PROJECT_ID is not set");
  if (!API_KEY.test(key)) throw new Fail("NEON_API_KEY does not look like an API key (whitespace or control characters)");
  if (!PROJECT_ID.test(project)) throw new Fail("NEON_PROJECT_ID does not look like a project id");
  return { key, project };
}

/**
 * Child branch that this tool may delete. Fails closed: anything not clearly a CI run branch is refused.
 * @param {any} b
 */
export function isDeletableCiBranch(b) {
  if (!b || typeof b !== "object") return false;
  if (typeof b.name !== "string" || !b.name.startsWith(NAME_PREFIX)) return false;
  if (typeof b.id !== "string" || !BRANCH_ID.test(b.id)) return false;
  if (typeof b.parent_id !== "string" || b.parent_id === "") return false;
  if (b.default === true || b.primary === true || b.protected === true) return false;
  return true;
}

/** @param {{ fetch: typeof fetch, sleep: (ms: number) => Promise<void>, log: (line: string) => void }} io */
function makeApi(io, key, project) {
  /**
   * One call with retries on network errors, 429 and 5xx. Returns `{ status, body }`; the body is parsed JSON or
   * null, never printed. Other statuses are returned to the caller, who decides.
   * @param {string} method @param {string} path @param {unknown} [json]
   */
  async function call(method, path, json) {
    let last = { status: 0, body: null };
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        const res = await io.fetch(`${API_BASE}/projects/${project}${path}`, {
          method,
          headers: { authorization: `Bearer ${key}`, accept: "application/json", ...(json ? { "content-type": "application/json" } : {}) },
          body: json ? JSON.stringify(json) : undefined,
          signal: AbortSignal.timeout(30_000),
        });
        let body = null;
        try {
          body = await res.json();
        } catch {
          body = null;
        }
        last = { status: res.status, body };
        if (res.status !== 429 && res.status !== 423 && res.status < 500) return last;
      } catch {
        last = { status: 0, body: null };
      }
      if (attempt < RETRY_DELAYS_MS.length) await io.sleep(RETRY_DELAYS_MS[attempt]);
    }
    return last;
  }
  return { call };
}

/** @param {number} status */
function authProblem(status) {
  return status === 401 || status === 403 || status === 404;
}

/** @param {(line: string) => void} log @param {string[]} secrets */
function maskAll(log, secrets) {
  for (const s of secrets) if (s) log(`::add-mask::${s}`);
}

/**
 * What the create response (documented: `branch`, `endpoints`, `operations`, `roles`, `databases`) must show: the
 * branch that was asked for, a child CI branch, and a read-write endpoint that belongs to it.
 * @param {any} created @param {string} name
 */
export function checkCreated(created, name) {
  const branch = created?.branch;
  if (!branch || branch.name !== name || typeof branch.id !== "string" || !BRANCH_ID.test(branch.id)) {
    throw new Fail("the branch Neon returned is not the one that was asked for");
  }
  if (!isDeletableCiBranch(branch)) throw new Fail("the new branch is not a child CI branch (default, protected or no parent)");
  const endpoint = Array.isArray(created.endpoints) ? created.endpoints[0] : undefined;
  if (!endpoint || typeof endpoint.host !== "string" || endpoint.host === "") throw new Fail("Neon returned no compute endpoint for the new branch");
  if (endpoint.branch_id !== undefined && endpoint.branch_id !== branch.id) throw new Fail("the endpoint does not belong to the new branch");
  if (endpoint.host.toLowerCase().includes("-pooler")) throw new Fail("the new branch's endpoint host is a pooled host");
  return { branchId: branch.id, endpointHost: endpoint.host.toLowerCase(), endpointId: typeof endpoint.id === "string" ? endpoint.id : "" };
}

/**
 * Which database and which login role to connect with. Databases come from the create response, or from
 * `GET /branches/{id}/databases` when it has none; the role is that database's owner and must exist on the branch
 * with password authentication. Several databases: only the one named `neondb`; otherwise refuse.
 * @param {any} databases @param {any} roles
 */
export function pickDatabaseAndRole(databases, roles) {
  const dbs = (Array.isArray(databases) ? databases : []).filter((/** @type {any} */ d) => typeof d?.name === "string" && typeof d?.owner_name === "string");
  if (dbs.length === 0) throw new Fail("the new branch lists no database");
  const db = dbs.length === 1 ? dbs[0] : dbs.find((/** @type {any} */ d) => d.name === "neondb");
  if (!db) throw new Fail("the new branch has several databases and none is named neondb");
  const role = (Array.isArray(roles) ? roles : []).find((/** @type {any} */ r) => r?.name === db.owner_name);
  if (!role) throw new Fail("the owner role of the database is not listed on the new branch");
  if (role.authentication_method !== undefined && role.authentication_method !== "password") throw new Fail("the owner role of the database does not use password authentication");
  return { database: db.name, role: db.owner_name };
}

/**
 * The direct URL from `GET /connection_uri` (documented response: `{ uri }`), normalised to `sslmode=require` only.
 * Its host must be exactly the branch's own endpoint host and never pooled.
 * @param {any} body @param {string} endpointHost
 */
export function connectionFromUri(body, endpointHost) {
  const uri = body?.uri;
  if (typeof uri !== "string") throw new Fail("Neon returned no connection URI for the new branch");
  let url;
  try {
    url = new URL(uri);
  } catch {
    throw new Fail("the connection URI Neon returned does not parse");
  }
  if (url.protocol !== "postgresql:" && url.protocol !== "postgres:") throw new Fail("the connection URI Neon returned is not a postgres URL");
  const host = url.hostname.toLowerCase();
  if (host.includes("-pooler")) throw new Fail("the connection URI Neon returned is a pooled host");
  if (host !== endpointHost) throw new Fail("the connection URI does not point at the new branch's own endpoint");
  if (!url.password || !url.username || url.pathname.length < 2) throw new Fail("the connection URI Neon returned is incomplete");
  const clean = `${url.protocol}//${url.username}:${url.password}@${url.host}${url.pathname}?sslmode=require`;
  return { url: clean, host, password: decodeURIComponent(url.password) };
}

/**
 * @param {{ env: Record<string, string | undefined>, fetch: typeof fetch, sleep: (ms: number) => Promise<void>, now: () => number,
 *   log: (line: string) => void, appendEnv: (text: string) => void }} io
 */
export async function createBranch(io) {
  const { key, project } = readApiSettings(io.env);
  const name = branchName(io.env, io.env.NEON_BRANCH_SUFFIX);
  const api = makeApi(io, key, project);
  const expires = new Date(io.now() + TTL_SECONDS * 1000).toISOString().replace(/\.\d{3}Z$/, "Z");
  const body = {
    branch: { name, expires_at: expires },
    endpoints: [{ type: "read_write", autoscaling_limit_min_cu: COMPUTE_MIN_CU, autoscaling_limit_max_cu: COMPUTE_MAX_CU }],
  };

  const waitedFrom = io.now();
  let res = await api.call("POST", "/branches", body);
  while (res.status !== 201 && res.status !== 200) {
    if (authProblem(res.status)) throw new Fail(`Neon rejected the API key or the project id (HTTP ${res.status}); nothing was created`);
    if (res.status === 0 || res.status === 429 || res.status >= 500) throw new Fail(`Neon did not answer the create request (HTTP ${res.status}) after retries; nothing was created`);
    // Any other refusal is treated as "no free branch slot" (the exact limit error was not confirmed in the docs):
    // free slots held by stale CI branches, then wait for a running one to finish.
    if (io.now() - waitedFrom >= SLOT_WAIT_MAX_MS) throw new Fail(`Neon refused to create the branch (HTTP ${res.status}) for 10 minutes; the project may be at its branch limit`);
    io.log(`Neon refused the branch (HTTP ${res.status}); freeing stale CI branches and waiting for a slot.`);
    await sweepBranches({ ...io, quiet: true });
    await io.sleep(SLOT_WAIT_MS);
    res = await api.call("POST", "/branches", body);
  }

  const made = checkCreated(res.body, name);
  // The ids and the key are masked before anything else happens; the branch exists from here on, so any failure
  // below leaves it to the always() delete step.
  maskAll(io.log, [made.branchId, made.endpointId, made.endpointHost, project, key]);
  let databases = res.body.databases;
  let roles = res.body.roles;
  if (!Array.isArray(databases) || databases.length === 0) {
    const r = await api.call("GET", `/branches/${made.branchId}/databases`);
    if (r.status !== 200) throw new Fail(`could not list the databases of the new branch (HTTP ${r.status})`);
    databases = r.body?.databases;
  }
  if (!Array.isArray(roles) || roles.length === 0) {
    const r = await api.call("GET", `/branches/${made.branchId}/roles`);
    if (r.status !== 200) throw new Fail(`could not list the roles of the new branch (HTTP ${r.status})`);
    roles = r.body?.roles;
  }
  const pick = pickDatabaseAndRole(databases, roles);
  const query = new URLSearchParams({ branch_id: made.branchId, database_name: pick.database, role_name: pick.role, pooled: "false" });
  const uriRes = await api.call("GET", `/connection_uri?${query}`);
  if (uriRes.status !== 200) throw new Fail(`could not get the connection URI of the new branch (HTTP ${uriRes.status})`);
  const conn = connectionFromUri(uriRes.body, made.endpointHost);
  // Mask first, write second: nothing below can print a value before it is masked.
  maskAll(io.log, [conn.url, conn.password, conn.host]);
  io.appendEnv(`CI_DATABASE_URL=${conn.url}\nCI_DATABASE_HOST=${conn.host}\n`);
  io.log(`Created the database branch ${name} (an expiry of ${TTL_SECONDS / 3600} hours was requested).`);
  return { name };
}

/**
 * Branches whose name contains `search` (documented query parameter, partial match), all pages. The list is
 * paginated (`limit`, `cursor`, `pagination.next`), so a single call is not enough once a project has many.
 * Returns null when a page cannot be read.
 * @param {{ call: (m: string, p: string, j?: unknown) => Promise<{ status: number, body: any }> }} api
 * @param {string} search
 * @returns {Promise<any[] | null>}
 */
async function listBranches(api, search) {
  /** @type {any[]} */
  const all = [];
  let cursor = "";
  const seen = new Set();
  for (let page = 0; page < 20; page++) {
    const q = new URLSearchParams({ search, limit: "100", ...(cursor ? { cursor } : {}) });
    const res = await api.call("GET", `/branches?${q}`);
    if (res.status !== 200 || !Array.isArray(res.body?.branches)) return null;
    all.push(...res.body.branches);
    const next = res.body?.pagination?.next;
    if (res.body.branches.length === 0 || typeof next !== "string" || next === "" || seen.has(next)) return all;
    seen.add(next);
    cursor = next;
  }
  return all;
}

/**
 * @param {any} io  { env, fetch, sleep, now, log }
 * @returns {Promise<{ deleted: number, skipped: number, failed: number }>}
 */
async function sweepBranches(io) {
  const { key, project } = readApiSettings(io.env);
  const api = makeApi(io, key, project);
  const branches = await listBranches(api, NAME_PREFIX);
  if (branches === null) throw new Fail("could not list the branches");
  let deleted = 0;
  let skipped = 0;
  let failed = 0;
  for (const b of branches) {
    if (typeof b?.name !== "string" || !b.name.startsWith(NAME_PREFIX)) continue;
    const created = Date.parse(b.created_at ?? "");
    const old = Number.isFinite(created) && io.now() - created > SWEEP_MAX_AGE_SECONDS * 1000;
    if (!isDeletableCiBranch(b) || !old) {
      skipped++;
      continue;
    }
    const del = await api.call("DELETE", `/branches/${b.id}`);
    if (del.status === 200 || del.status === 202 || del.status === 404) deleted++;
    else failed++;
  }
  if (!io.quiet) io.log(`Sweep: ${deleted} stale CI branches deleted, ${skipped} left alone, ${failed} could not be deleted.`);
  return { deleted, skipped, failed };
}

/** @param {{ env: Record<string, string | undefined>, fetch: typeof fetch, sleep: (ms: number) => Promise<void>, now: () => number, log: (line: string) => void }} io */
export async function sweep(io) {
  const r = await sweepBranches(io);
  return r.failed > 0 ? 1 : 0;
}

/**
 * Delete this run's branch by NAME (so it works even when `create` died before reporting an id). Never fails the
 * job: a branch that stays is removed by its TTL and the hourly sweep.
 * @param {{ env: Record<string, string | undefined>, fetch: typeof fetch, sleep: (ms: number) => Promise<void>, now: () => number, log: (line: string) => void }} io
 */
export async function deleteBranch(io) {
  const { key, project } = readApiSettings(io.env);
  const name = branchName(io.env, io.env.NEON_BRANCH_SUFFIX);
  const api = makeApi(io, key, project);
  const branches = await listBranches(api, name);
  if (branches === null) {
    io.log(`::warning::Could not list the branches to delete ${name}; the hourly sweep will remove it.`);
    return 0;
  }
  const matches = branches.filter((/** @type {any} */ b) => b?.name === name);
  if (matches.length === 0) {
    io.log(`The database branch ${name} does not exist (nothing to delete).`);
    return 0;
  }
  for (const b of matches) {
    if (!isDeletableCiBranch(b)) {
      io.log(`::warning::Refusing to delete ${name}: it is not a child CI branch.`);
      return 0;
    }
    const del = await api.call("DELETE", `/branches/${b.id}`);
    if (del.status === 200 || del.status === 202 || del.status === 404) io.log(`Deleted the database branch ${name}.`);
    else io.log(`::warning::Could not delete the database branch ${name} (HTTP ${del.status}); the hourly sweep (and Neon's expiry, if honoured) will remove it.`);
  }
  return 0;
}

/**
 * Connect to the new branch until its compute answers. A compute that never starts (the project's concurrently
 * active compute limit) fails here with a fixed message instead of deep inside a migration.
 * @param {{ env: Record<string, string | undefined>, sleep: (ms: number) => Promise<void>, log: (line: string) => void,
 *   connect: (url: string) => Promise<void> }} io
 */
export async function waitForDatabase(io) {
  const url = io.env.CI_DATABASE_URL ?? "";
  if (!url) throw new Fail("CI_DATABASE_URL is not set");
  for (let i = 1; i <= READY_TRIES; i++) {
    try {
      await io.connect(url);
      io.log("The new database accepts connections.");
      return;
    } catch {
      if (i < READY_TRIES) await io.sleep(READY_DELAY_MS);
    }
  }
  throw new Fail("the new database did not accept connections in 3 minutes (the project's active compute limit or Neon itself)");
}

async function realConnect(/** @type {string} */ url) {
  const { Pool } = await import("@neondatabase/serverless");
  const pool = new Pool({ connectionString: url });
  try {
    await pool.query("select 1");
  } finally {
    await pool.end().catch(() => {});
  }
}

/** @param {string[]} argv */
export async function main(argv, env = process.env) {
  const command = argv[0];
  const log = (/** @type {string} */ line) => console.log(line);
  const io = {
    env,
    fetch: globalThis.fetch,
    sleep: (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    log,
    connect: realConnect,
    appendEnv: (/** @type {string} */ text) => {
      if (!env.GITHUB_ENV) throw new Fail("GITHUB_ENV is not set");
      fs.appendFileSync(env.GITHUB_ENV, text);
    },
  };
  try {
    if (command === "create") await createBranch(io);
    else if (command === "wait") await waitForDatabase(io);
    else if (command === "delete") return await deleteBranch(io);
    else if (command === "sweep") return await sweep(io);
    else {
      console.error("usage: node scripts/ci/neon-branch.mjs create|wait|delete|sweep");
      return 2;
    }
    return 0;
  } catch (error) {
    // Fixed text only: a Fail message is written in this file; anything else is reduced to a constant.
    console.error(`neon-branch ${command} FAILED: ${error instanceof Fail ? error.message : "unexpected error"}`);
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2)));

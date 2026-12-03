// First job of .github/workflows/deploy-staging.yml: may this commit be deployed? It reads GitHub only (no AWS,
// no secret but the workflow's own read-only token) and decides with evaluateGate() from deploy-lib.mjs.
//
//   - the run must be on `main` (the `staging` environment also accepts only `main`, so this is the second lock);
//   - `checks`, `dependency-review` and `integration` must be green on the commit's merged pull request, and
//     `checks` also on the commit itself (see evaluateGate for why).
//
// Output: fixed lines only to the log, and `sha=` and `tag=` for $GITHUB_OUTPUT on stdout when allowed.
// Exit 0 allowed, 1 refused, 2 could not decide (also a refusal: the workflow stops).
// Plain Node, no dependency, and it reads no environment variable (so it is not on the process.env allow-list, audit 15
// item 5): the repository, commit and ref come as arguments and the read-only token on STDIN, never on the command line.
//   printf %s "$GH_TOKEN" | node scripts/ci/deploy-gate.mjs --repo <owner/name> --sha <40 hex> --ref <ref>
import { pathToFileURL } from "node:url";
import { evaluateGate, imageTagFor } from "./deploy-lib.mjs";

const API = "https://api.github.com";
const REPO = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

async function getJson(path, token, fetchImpl) {
  const response = await fetchImpl(`${API}${path}`, {
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "aireport-deploy-gate" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`github_${response.status}`);
  return response.json();
}

/** All check runs of a commit (pages of 100, at most 5 pages). */
async function checkRuns(repo, sha, token, fetchImpl) {
  const all = [];
  for (let page = 1; page <= 5; page += 1) {
    const body = await getJson(`/repos/${repo}/commits/${sha}/check-runs?per_page=100&page=${page}`, token, fetchImpl);
    const runs = Array.isArray(body.check_runs) ? body.check_runs : [];
    all.push(...runs);
    if (runs.length < 100) break;
  }
  return all;
}

/**
 * @param {{ repo: string, sha: string, ref: string, token: string, fetchImpl?: typeof fetch, log?: (line: string) => void }} io
 * @returns {Promise<{ code: 0 | 1 | 2, sha?: string, tag?: string }>}
 */
export async function runGate({ repo, sha, ref, token, fetchImpl = fetch, log = console.log }) {
  if (!REPO.test(String(repo)) || !token) {
    log("gate: not configured (repository or token missing)");
    return { code: 2 };
  }
  let tag;
  try {
    tag = imageTagFor(sha);
  } catch {
    log("gate: the commit id is not a full 40-character sha");
    return { code: 2 };
  }
  if (ref !== "refs/heads/main") {
    log("FAIL the run is not on main");
    return { code: 1 };
  }
  try {
    const onCommit = await checkRuns(repo, sha, token, fetchImpl);
    const pulls = await getJson(`/repos/${repo}/commits/${sha}/pulls`, token, fetchImpl);
    const merged = (Array.isArray(pulls) ? pulls : []).find((p) => p?.merge_commit_sha === sha && p?.merged_at);
    const headSha = merged?.head?.sha;
    const onPullRequest = typeof headSha === "string" && /^[0-9a-f]{40}$/.test(headSha) ? await checkRuns(repo, headSha, token, fetchImpl) : null;
    const { ok, lines } = evaluateGate({ onCommit, onPullRequest });
    for (const line of lines) log(line);
    if (!ok) {
      log("gate: REFUSED (a required check is not green)");
      return { code: 1 };
    }
    log("gate: allowed");
    return { code: 0, sha, tag };
  } catch (error) {
    // Only a code like github_403 ever reaches the log, never a body or a header.
    log(`gate: could not decide (${/^github_\d{3}$/.test(error?.message) ? error.message : "request_failed"})`);
    return { code: 2 };
  }
}

/** @param {string[]} argv @returns {{ repo?: string, sha?: string, ref?: string }} */
export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!["--repo", "--sha", "--ref"].includes(key) || i + 1 >= argv.length) return {};
    out[key.slice(2)] = argv[i + 1];
  }
  return out;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

export async function main(argv, token, log = (line) => process.stderr.write(`${line}\n`)) {
  const { repo, sha, ref } = parseArgs(argv);
  const result = await runGate({ repo, sha, ref, token, log });
  // stdout is exactly the $GITHUB_OUTPUT lines; the log goes to stderr.
  if (result.code === 0) process.stdout.write(`sha=${result.sha}\ntag=${result.tag}\n`);
  return result.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(await main(process.argv.slice(2), await readStdin()));

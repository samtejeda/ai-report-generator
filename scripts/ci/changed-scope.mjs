// CI helper for the `integration-scope` job in .github/workflows/ci.yml: decides whether a pull request
// changes ONLY documentation, so the slow database suites can be skipped (and the required `integration`
// check can still report success in seconds). Plain Node, no dependencies, no environment access.
//
// HOW the changed files are computed: on a `pull_request` run the checkout is GitHub's own merge commit of the
// base branch tip (first parent) and the PR head (second parent). The files are `git diff --name-only
// --no-renames -z HEAD^1 HEAD`: exactly what merging this PR would change, as of this run. GitHub rebuilds that
// merge commit on every push, so a force-push or a rebase is recomputed from scratch; nothing comes from the
// event payload's before/after SHAs or the commit list. `--no-renames` lists both the old and the new path, so
// moving `lib/x.ts` to `docs/x.md` is still a code change.
//
// DOCS-ONLY means every changed path is `*.md` (lowercase extension), or under `docs/`, or under
// `audit-prompts/`. Everything else (`.github/`, `scripts/`, `drizzle/`, `README.MD`, `docs-evil/`, `x.md.ts`)
// is a code change and takes the full path.
//
// FAILS CLOSED: any doubt means the full path. An empty diff, a git error, a HEAD that is not a two-parent
// merge commit, or any event other than `pull_request` (schedule, manual run) all answer docs_only=false.
//
// Output: stdout is ONLY `docs_only=<true|false>` and `reason=<code>` (the workflow appends it to $GITHUB_OUTPUT);
// one human line goes to stderr with file names reduced to printable ASCII, so a hostile file name cannot
// inject a workflow command (a line starting with `::`) into the public log.
//
// Usage: node scripts/ci/changed-scope.mjs <github event name>
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

export const DOCS_DIRS = ["docs/", "audit-prompts/"];

/** @param {string} path a git path (forward slashes, relative to the repository root) */
export function isDocsPath(path) {
  if (!path) return false;
  return path.endsWith(".md") || DOCS_DIRS.some((dir) => path.startsWith(dir));
}

/**
 * @param {string[]} paths
 * @returns {{ docsOnly: boolean, reason: string, total: number, firstOther?: string }}
 */
export function classify(paths) {
  if (paths.length === 0) return { docsOnly: false, reason: "no_changed_files", total: 0 };
  const firstOther = paths.find((p) => !isDocsPath(p));
  if (firstOther !== undefined) return { docsOnly: false, reason: "code_changed", total: paths.length, firstOther };
  return { docsOnly: true, reason: "all_docs", total: paths.length };
}

/** `git diff -z` output: NUL-terminated paths. */
export function parseNameZ(output) {
  return output.split("\0").filter((p) => p.length > 0);
}

/** Printable ASCII only, so a file name can neither break a log line nor start a workflow command. */
export function safeName(name, max = 120) {
  const cleaned = String(name).replace(/[^\x20-\x7e]/g, "?").replace(/:/g, "_");
  return cleaned.length > max ? `${cleaned.slice(0, max)}...` : cleaned;
}

/** @param {string[]} args */
function defaultGit(args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
}

/**
 * @param {{ eventName: string, git?: (args: string[]) => string }} io
 * @returns {{ docsOnly: boolean, reason: string, total: number, firstOther?: string }}
 */
export function decide({ eventName, git = defaultGit }) {
  if (eventName !== "pull_request") return { docsOnly: false, reason: `event_${/^[a-z_]{1,30}$/.test(eventName) ? eventName : "unknown"}`, total: 0 };
  try {
    const parents = git(["rev-list", "--parents", "-n", "1", "HEAD"]).trim().split(" ");
    if (parents.length !== 3) return { docsOnly: false, reason: "not_a_merge_commit", total: 0 };
    return classify(parseNameZ(git(["diff", "--name-only", "--no-renames", "-z", "HEAD^1", "HEAD"])));
  } catch {
    return { docsOnly: false, reason: "git_error", total: 0 };
  }
}

/** @param {{ docsOnly: boolean, reason: string, total: number, firstOther?: string }} d */
export function describe(d) {
  if (d.docsOnly) return `integration scope: FAST PATH, all ${d.total} changed files are documentation (*.md, docs/, audit-prompts/); the database suites are not needed`;
  if (d.reason === "code_changed") return `integration scope: FULL PATH, ${d.total} changed files, first non-documentation file: ${safeName(d.firstOther ?? "")}`;
  return `integration scope: FULL PATH (${d.reason})`;
}

export function main(argv) {
  const d = decide({ eventName: argv[0] ?? "" });
  process.stdout.write(`docs_only=${d.docsOnly}\nreason=${d.reason}\n`);
  process.stderr.write(`${describe(d)}\n`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));

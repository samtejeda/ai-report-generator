import { afterEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classify, decide, describe as describeDecision, isDocsPath, parseNameZ, safeName } from "./changed-scope.mjs";

// Real git repositories in temporary directories: the classifier reads a real merge commit, as it does in CI.
// No network, no database.

const SCRIPT = path.resolve(import.meta.dirname, "changed-scope.mjs");
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
}
function put(cwd: string, rel: string, content = "x\n") {
  fs.mkdirSync(path.dirname(path.join(cwd, rel)), { recursive: true });
  fs.writeFileSync(path.join(cwd, rel), content);
}
function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-"));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  for (const f of ["lib/x.ts", "app/page.tsx", "README.md", "docs/a.md", "scripts/ci/tool.mjs"]) put(dir, f);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}
/** The PR as GitHub checks it out: a merge commit, base tip first, PR head second. */
function mergePr(dir: string, edit: (dir: string) => void, branch = "pr") {
  git(dir, "checkout", "-q", "-b", branch);
  edit(dir);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", "pr change");
  git(dir, "checkout", "-q", "main");
  git(dir, "merge", "-q", "--no-ff", "-m", "merge", branch);
}
const decideIn = (dir: string, eventName = "pull_request") => decide({ eventName, git: (args) => git(dir, ...args) });

describe("isDocsPath", () => {
  it("is docs for *.md anywhere, docs/ and audit-prompts/", () => {
    for (const p of ["README.md", "CLAUDE.md", "a/b/c.md", "docs/RUNBOOK.md", "docs/image.png", "docs/deep/x.json", "audit-prompts/08.md", "audit-prompts/notes.txt"]) {
      expect(isDocsPath(p), p).toBe(true);
    }
  });
  it("is not docs for look-alikes and everything else", () => {
    for (const p of ["x.md.ts", "docs-evil/a.ts", "app/docs/a.ts", "audit-prompts-x/a.ts", "README.MD", "lib/x.ts", ".github/workflows/ci.yml", "scripts/ci/smoke.mjs", "drizzle/0001.sql", "package.json", "md", ".md.bak", ""]) {
      expect(isDocsPath(p), p || "(empty)").toBe(false);
    }
    expect(isDocsPath("docs")).toBe(false); // a file named docs, not the directory
  });
});

describe("classify", () => {
  it("docs-only, code, and empty", () => {
    expect(classify(["README.md", "docs/a.md"])).toEqual({ docsOnly: true, reason: "all_docs", total: 2 });
    expect(classify(["README.md", "lib/x.ts", "docs/a.md"])).toEqual({ docsOnly: false, reason: "code_changed", total: 3, firstOther: "lib/x.ts" });
    expect(classify([])).toEqual({ docsOnly: false, reason: "no_changed_files", total: 0 });
  });
  it("one code file among many docs files is enough for the full path", () => {
    const paths = [...Array.from({ length: 500 }, (_, i) => `docs/f${i}.md`), "lib/z.ts"];
    expect(classify(paths).docsOnly).toBe(false);
  });
  it("parses NUL-separated names, including odd ones", () => {
    expect(parseNameZ("a b.md\0docs/c\nd.md\0")).toEqual(["a b.md", "docs/c\nd.md"]);
    expect(parseNameZ("")).toEqual([]);
  });
});

describe("decide, on a real merge commit", () => {
  it("a docs-only PR takes the fast path", () => {
    const dir = makeRepo();
    mergePr(dir, (d) => {
      put(d, "README.md", "changed\n");
      put(d, "docs/new.md");
      put(d, "docs/pic.png");
      put(d, "audit-prompts/01.txt");
      put(d, "notes/deep/nested.md");
    });
    expect(decideIn(dir)).toMatchObject({ docsOnly: true, reason: "all_docs", total: 5 });
  });
  it("docs plus one code file takes the full path and names the first code file", () => {
    const dir = makeRepo();
    mergePr(dir, (d) => {
      put(d, "docs/new.md");
      put(d, "lib/x.ts", "changed\n");
    });
    expect(decideIn(dir)).toMatchObject({ docsOnly: false, reason: "code_changed", firstOther: "lib/x.ts" });
  });
  it("a workflow, script or migration change is never docs", () => {
    for (const file of [".github/workflows/ci.yml", "scripts/ci/changed-scope.mjs", "drizzle/0099_x.sql", "package-lock.json"]) {
      const dir = makeRepo();
      mergePr(dir, (d) => put(d, file));
      expect(decideIn(dir).docsOnly, file).toBe(false);
    }
  });
  it("deleting a code file is a code change", () => {
    const dir = makeRepo();
    mergePr(dir, (d) => fs.rmSync(path.join(d, "lib/x.ts")));
    expect(decideIn(dir)).toMatchObject({ docsOnly: false, firstOther: "lib/x.ts" });
  });
  it("moving code into docs/ is still a code change (renames list both paths)", () => {
    const dir = makeRepo();
    mergePr(dir, (d) => {
      fs.mkdirSync(path.join(d, "docs"), { recursive: true });
      git(d, "mv", "lib/x.ts", "docs/x.md");
    });
    // With rename detection on, `git diff --name-only` would list only docs/x.md and this would pass as docs.
    expect(git(dir, "diff", "--name-only", "HEAD^1", "HEAD").trim()).toBe("docs/x.md");
    expect(decideIn(dir)).toMatchObject({ docsOnly: false, firstOther: "lib/x.ts" });
  });
  it("moving docs into code is a code change too", () => {
    const dir = makeRepo();
    mergePr(dir, (d) => git(d, "mv", "docs/a.md", "lib/a.ts"));
    expect(decideIn(dir).docsOnly).toBe(false);
  });
  it("file names with spaces, unicode and newlines are read whole", () => {
    const dir = makeRepo();
    mergePr(dir, (d) => {
      put(d, "docs/with space.md");
      put(d, "docs/café ✓.md");
      put(d, "notes/line\nbreak.md");
    });
    expect(decideIn(dir)).toMatchObject({ docsOnly: true, total: 3 });
    const dir2 = makeRepo();
    mergePr(dir2, (d) => {
      put(d, "docs/ok.md");
      put(d, "notes/line\nbreak.ts");
    });
    expect(decideIn(dir2).docsOnly).toBe(false);
  });
  it("an empty PR fails closed", () => {
    const dir = makeRepo();
    mergePr(dir, () => undefined);
    // `git merge --no-ff` of an identical tree still makes a merge commit with an empty diff.
    expect(decideIn(dir)).toMatchObject({ docsOnly: false, reason: "no_changed_files" });
  });
  it("a HEAD that is not a two-parent merge commit fails closed", () => {
    const dir = makeRepo();
    put(dir, "docs/only.md");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "docs on main");
    expect(decideIn(dir)).toMatchObject({ docsOnly: false, reason: "not_a_merge_commit" });
  });
  it("outside a git repository it fails closed", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "scope-none-"));
    dirs.push(dir);
    expect(decideIn(dir)).toMatchObject({ docsOnly: false, reason: "git_error" });
  });
  it("anything but a pull_request is always the full path", () => {
    const dir = makeRepo();
    mergePr(dir, (d) => put(d, "docs/new.md"));
    expect(decideIn(dir, "pull_request").docsOnly).toBe(true);
    for (const event of ["schedule", "workflow_dispatch", "push", "", "weird event!"]) {
      const d = decideIn(dir, event);
      expect(d.docsOnly, event).toBe(false);
      expect(d.reason).toMatch(/^event_[a-z_]+$/);
    }
  });
});

describe("a force-push or a rebase cannot fool it", () => {
  it("the answer follows the PR's current merge result, recomputed each run", () => {
    const dir = makeRepo();
    // First push: code and docs. Merge result has code: full path.
    mergePr(dir, (d) => {
      put(d, "lib/x.ts", "first push\n");
      put(d, "docs/a.md", "first push\n");
    });
    expect(decideIn(dir).docsOnly).toBe(false);
    // Force-push replaces the branch with docs only: a new merge commit, a new answer.
    git(dir, "reset", "-q", "--hard", "HEAD^1");
    git(dir, "branch", "-q", "-D", "pr");
    mergePr(dir, (d) => put(d, "docs/a.md", "second push\n"));
    expect(decideIn(dir)).toMatchObject({ docsOnly: true });
    // And back: a later force-push that adds code again is full path again.
    git(dir, "reset", "-q", "--hard", "HEAD^1");
    git(dir, "branch", "-q", "-D", "pr");
    mergePr(dir, (d) => {
      put(d, "docs/a.md", "third push\n");
      put(d, "app/page.tsx", "third push\n");
    });
    expect(decideIn(dir).docsOnly).toBe(false);
  });
  it("a PR whose early commit touched code but whose final result does not is docs-only, because that is what merges", () => {
    const dir = makeRepo();
    git(dir, "checkout", "-q", "-b", "pr");
    put(dir, "lib/x.ts", "temporary\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "code");
    git(dir, "checkout", "-q", "main", "--", "lib/x.ts"); // restore the base version of the file
    put(dir, "docs/a.md", "docs\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "revert and docs");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "merge", "pr");
    expect(decideIn(dir)).toMatchObject({ docsOnly: true, total: 1 });
  });
  it("a rebase onto a moved base gives the same answer as the merge result", () => {
    const dir = makeRepo();
    git(dir, "checkout", "-q", "-b", "pr");
    put(dir, "docs/mine.md");
    put(dir, "lib/x.ts", "pr change\n");
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "pr");
    git(dir, "checkout", "-q", "main");
    put(dir, "docs/other.md"); // the base moved on, docs only
    git(dir, "add", "-A");
    git(dir, "commit", "-q", "-m", "base moved");
    git(dir, "checkout", "-q", "pr");
    git(dir, "rebase", "-q", "main");
    git(dir, "checkout", "-q", "main");
    git(dir, "merge", "-q", "--no-ff", "-m", "merge", "pr");
    // Only the PR's own changes count, not what the base did meanwhile.
    expect(decideIn(dir)).toMatchObject({ docsOnly: false, firstOther: "lib/x.ts", total: 2 });
  });
});

describe("output for the public log", () => {
  it("safeName reduces a name to printable ASCII with no colons", () => {
    expect(safeName("::error::x\n::add-mask::y.ts")).toBe("__error__x?__add-mask__y.ts");
    expect(safeName("café ✓")).toBe("caf? ?");
    expect(safeName("a".repeat(200)).length).toBeLessThan(130);
  });
  it("the CLI prints only fixed key=value lines on stdout, whatever the file is called", () => {
    const dir = makeRepo();
    mergePr(dir, (d) => put(d, "evil/::error::pwn\n::add-mask::x.ts"));
    const run = spawnSync("node", [SCRIPT, "pull_request"], { cwd: dir, encoding: "utf8" });
    expect(run.status).toBe(0);
    expect(run.stdout).toBe("docs_only=false\nreason=code_changed\n");
    const lines = run.stderr.trimEnd().split("\n");
    expect(lines.length).toBe(1);
    expect(lines[0]).toMatch(/^integration scope: FULL PATH, 1 changed files, first non-documentation file: /);
    expect(lines[0]).not.toMatch(/::/);
  });
  it("the CLI says which path it took", () => {
    const dir = makeRepo();
    mergePr(dir, (d) => put(d, "docs/x.md"));
    const fast = spawnSync("node", [SCRIPT, "pull_request"], { cwd: dir, encoding: "utf8" });
    expect(fast.stdout).toBe("docs_only=true\nreason=all_docs\n");
    expect(fast.stderr).toContain("FAST PATH, all 1 changed files are documentation");
    const nightly = spawnSync("node", [SCRIPT, "schedule"], { cwd: dir, encoding: "utf8" });
    expect(nightly.stdout).toBe("docs_only=false\nreason=event_schedule\n");
    expect(nightly.stderr).toContain("FULL PATH (event_schedule)");
    expect(describeDecision({ docsOnly: false, reason: "git_error", total: 0 })).toBe("integration scope: FULL PATH (git_error)");
  });
});

// Structural audit of the container image (Dockerfile), run by .github/workflows/image.yml and by hand after a build:
//   node scripts/ci/image-audit.mjs <image> [--sentinel <text>]
//
// It answers, from the built image itself and not from the Dockerfile text: does it run as an unprivileged user, is its
// baked-in environment free of anything secret-shaped, does it expose only the app's port, is the code read-only to the
// process, is there no environment file, repository history, test or owner-tooling inside, and is a decoy secret that was
// planted in the build context (the sentinel) absent from the image's files and from its build history?
//
// The sentinel works like this: the workflow writes a unique text into `.env.local` and `.env.test.local` in the build
// context before `docker build`. `.dockerignore` must keep both out. If the text is found anywhere in the image, the
// image would also carry a real developer's file.
//
// The log of a CI run is public: this prints a fixed code per finding (and at most five file paths from inside the
// image, printable ASCII only), never an environment value, never a file's content, never the sentinel.
// Plain Node, no dependency.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** The only environment names the image may carry (the base image's and the Dockerfile's own). */
export const ALLOWED_ENV_NAMES = ["PATH", "NODE_VERSION", "YARN_VERSION", "NODE_ENV", "NEXT_TELEMETRY_DISABLED", "HOSTNAME", "PORT"];
export const EXPECTED_USER = "10001:10001";
export const EXPECTED_PORT = "3000/tcp";
export const EXPECTED_CMD = ["node", "server.js"];
/** Directories searched for files that must not be in the image (not /etc/ssl and /usr: certificates are legitimate there). */
export const SEARCH_ROOTS = ["/app", "/home", "/root", "/opt", "/srv", "/tmp", "/var/www"];
/** Names that must not exist anywhere under SEARCH_ROOTS. */
export const FORBIDDEN_NAMES = [".env", ".env.*", ".git", "*.test.ts", "*.test.tsx", "drizzle.config.ts", "*.pem", "mfa-reset.mjs", "bootstrap-owner.mjs"];

/**
 * @param {any} inspect the parsed `docker image inspect` entry
 * @returns {string[]} fixed finding codes; empty means the configuration is as intended
 */
export function auditConfig(inspect) {
  const findings = [];
  const config = inspect?.Config ?? {};
  if (config.User !== EXPECTED_USER) findings.push("user_not_the_unprivileged_user");
  const names = (Array.isArray(config.Env) ? config.Env : []).map((entry) => String(entry).split("=")[0]);
  if (names.some((name) => !ALLOWED_ENV_NAMES.includes(name))) findings.push("environment_holds_an_unexpected_name");
  if (names.some((name) => /SECRET|PASSWORD|PASSWD|TOKEN|KEY|CREDENTIAL|DATABASE|URL/i.test(name))) findings.push("environment_holds_a_secret_shaped_name");
  const ports = Object.keys(config.ExposedPorts ?? {});
  if (ports.length !== 1 || ports[0] !== EXPECTED_PORT) findings.push("exposed_ports_are_not_only_3000");
  if (JSON.stringify(config.Cmd ?? null) !== JSON.stringify(EXPECTED_CMD)) findings.push("command_is_not_node_server_js");
  return findings;
}

/** Printable ASCII only, at most `max` characters: a path inside the image can neither break a log line nor start a workflow command. */
export function safePath(value, max = 120) {
  const cleaned = String(value).replace(/[^\x20-\x7e]/g, "?").replace(/::/g, ":_");
  return cleaned.length > max ? `${cleaned.slice(0, max)}...` : cleaned;
}

/** @returns {string} the `find` expression for the forbidden names under the search roots */
export function findCommand() {
  const names = FORBIDDEN_NAMES.map((n) => `-name '${n}'`).join(" -o ");
  return `find ${SEARCH_ROOTS.join(" ")} -xdev \\( ${names} \\) 2>/dev/null | head -20`;
}

const lines = (text) => String(text).split("\n").map((l) => l.trim()).filter(Boolean);

/**
 * Runs every check. `docker` is injected so the tests need no Docker: (args: string[]) => { status: number | null, stdout: string }.
 * @param {{ image: string, sentinel?: string, docker?: (args: string[]) => { status: number | null, stdout: string }, log?: (line: string) => void }} io
 * @returns {{ ok: boolean, findings: string[] }}
 */
export function auditImage({ image, sentinel, docker = defaultDocker, log = console.log }) {
  const findings = [];
  const report = (code, passed, extra = "") => {
    log(`${passed ? "PASS" : "FAIL"} image.${code}${extra}`);
    if (!passed) findings.push(code);
  };

  const inspected = docker(["image", "inspect", image]);
  let inspect = null;
  try {
    inspect = JSON.parse(inspected.stdout)[0];
  } catch {
    inspect = null;
  }
  if (inspected.status !== 0 || !inspect) {
    log("FAIL image.inspect (the image could not be inspected)");
    return { ok: false, findings: ["inspect"] };
  }
  const config = auditConfig(inspect);
  for (const code of ["user_not_the_unprivileged_user", "environment_holds_an_unexpected_name", "environment_holds_a_secret_shaped_name", "exposed_ports_are_not_only_3000", "command_is_not_node_server_js"]) {
    report(code, !config.includes(code));
  }

  const uid = docker(["run", "--rm", "--entrypoint", "id", image, "-u"]);
  report("process_runs_as_uid_10001", uid.status === 0 && uid.stdout.trim() === "10001");

  const sh = (script, user = "0") => docker(["run", "--rm", "--user", user, "--entrypoint", "sh", ...(sentinel ? ["--env", `AUDIT_SENTINEL=${sentinel}`] : []), image, "-c", script]);

  const forbidden = lines(sh(findCommand()).stdout);
  report("no_env_file_git_test_or_owner_tooling", forbidden.length === 0, forbidden.length ? ` (${forbidden.length} found: ${forbidden.slice(0, 5).map((p) => safePath(p)).join(", ")})` : "");

  const ownedByApp = lines(sh("find /app -xdev -user 10001 -not -path /app/.next/cache -not -path '/app/.next/cache/*' 2>/dev/null | head -20").stdout);
  report("application_files_are_not_owned_by_the_process", ownedByApp.length === 0, ownedByApp.length ? ` (${ownedByApp.length} found: ${ownedByApp.slice(0, 5).map((p) => safePath(p)).join(", ")})` : "");

  const writable = lines(sh("find /app -xdev -perm -0002 -not -type l 2>/dev/null | head -20").stdout);
  report("no_world_writable_application_file", writable.length === 0, writable.length ? ` (${writable.length} found: ${writable.slice(0, 5).map((p) => safePath(p)).join(", ")})` : "");

  if (sentinel) {
    const roots = ["/app", "/home", "/root", "/opt", "/srv", "/etc", "/usr/local", "/var", "/tmp"].join(" ");
    const hits = lines(sh(`grep -rIlF -e "$AUDIT_SENTINEL" ${roots} 2>/dev/null | head -5`).stdout);
    report("decoy_secret_is_not_in_the_image_files", hits.length === 0, hits.length ? ` (${hits.length} found: ${hits.map((p) => safePath(p)).join(", ")})` : "");
    const history = docker(["history", "--no-trunc", "--format", "{{.CreatedBy}}", image]);
    report("decoy_secret_is_not_in_the_build_history", history.status === 0 && !history.stdout.includes(sentinel));
  }
  return { ok: findings.length === 0, findings };
}

function defaultDocker(args) {
  const r = spawnSync("docker", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] });
  return { status: r.status, stdout: r.stdout ?? "" };
}

export function main(argv) {
  const image = argv[0];
  if (!image || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,255}$/.test(image)) {
    console.log("image-audit: usage: node scripts/ci/image-audit.mjs <image> [--sentinel <text>]");
    return 2;
  }
  let sentinel;
  if (argv[1] === "--sentinel") {
    sentinel = argv[2];
    if (!sentinel || sentinel.length < 16) {
      console.log("image-audit: the sentinel must be at least 16 characters");
      return 2;
    }
  } else if (argv.length > 1) {
    console.log("image-audit: unknown argument");
    return 2;
  }
  const { ok, findings } = auditImage({ image, sentinel });
  console.log(ok ? "image-audit: PASSED" : `image-audit: FAILED (${findings.length} findings)`);
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exit(main(process.argv.slice(2)));

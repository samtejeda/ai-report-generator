import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// What went wrong on the first real staging setup (2026-12), pinned so the guide cannot drift back:
// a pooled host typed from the region (every login answered 28P01), a zsh `read -p` that left the value empty, passwords
// retyped by hand, and a check script that printed the connection settings (password included) when a connect failed.

const root = path.resolve(import.meta.dirname, "../..");
const guide = fs.readFileSync(path.join(root, "docs/AWS-STAGING-SETUP.md"), "utf8");
const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8")) as { packages: Record<string, { version: string }> };

/** The guide's check script (the one in the CloudShell step), as written. */
const checkScript = /cat > ~\/aireport-aws\/neon-test\/check\.mjs <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(guide)?.[1] ?? "";
/** The one block of 5.7.2, as written. */
const storeBlock = /```sh\n(\(\n {2}set -u\n[\s\S]*?\n\))\n```/.exec(guide)?.[1] ?? "";

function runCheck(script: string, url: string) {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: root, env: { URL_UNDER_TEST: url } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 20000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("the setup guide's Neon host, role and SSM steps", () => {
  it("never shows the region-only pooled host as something to use, and never an `ep-xxxx` placeholder", () => {
    expect(guide).not.toMatch(/ep-xxxx/);
    // the region-only form may appear only directly after "**not** `", as the thing NOT to use
    for (const m of guide.matchAll(/ep-[^\s`]*-pooler\.us-east-\d/g)) expect(guide.slice(0, m.index).endsWith("**not** `"), `region-only host at ${m.index}`).toBe(true);
    expect(guide).toContain("Never type or build a host from the region");
    expect(guide).toContain("c-8");
  });
  it("tells the reader to copy the pooled host from the Connect dialog and to check it with the app's own driver, not psql", () => {
    expect(guide).toContain("switch **Connection pooling on**");
    expect(guide).toContain("with the app's own driver");
    expect(guide).toMatch(/not `psql`/);
    expect(guide).toContain("28P01");
    expect(guide).toMatch(/every\*\* role/);
  });
  it("uses a read form that works in zsh and bash, and warns about pasting a read line together with the next lines", () => {
    // `read -p` (also -rsp) fails in zsh with "no coprocess": no code block may use it (the warning text may name it)
    const code = [...guide.matchAll(/```[a-z]*\n([\s\S]*?)\n```/g)].map((m) => m[1]).join("\n");
    expect(code).toContain("read -rs");
    expect(code).not.toMatch(/\bread\s+(?:-[a-z]+\s+)*-[a-z]*p\b/);
    expect(guide).toContain("no coprocess");
    expect(guide).toContain("swallows");
    expect(guide).toContain("one parenthesized block");
    expect(guide).toContain("NAME='value'");
    expect(guide).toContain("CloudShell closes when idle");
    for (const m of guide.matchAll(/read -rs? ?([A-Z_]+)/g)) expect(m[1]).toMatch(/^[A-Z_]+$/);
  });
  it("stores the two URLs from the shell that generated the passwords, overwriting, after testing, with nothing typed or copied", () => {
    expect(storeBlock.length).toBeGreaterThan(500);
    expect(storeBlock).toContain("openssl rand -hex 24");
    expect(storeBlock).toContain("ALTER ROLE app_login_staging");
    expect(storeBlock).toContain("ALTER ROLE auth_login_staging");
    expect(storeBlock).toContain("--overwrite");
    expect(storeBlock).toMatch(/put \/aireport\/staging\/DATABASE_URL "\$APP_URL"/);
    expect(storeBlock).toMatch(/put \/aireport\/staging\/AUTH_DATABASE_URL "\$AUTH_URL"/);
    expect(storeBlock).toContain("--type SecureString");
    expect(storeBlock).toContain("ep-*-pooler.*.aws.neon.tech");
    // test before store, both logins, and a failed test stops the block before anything is stored
    const at = (needle: string) => storeBlock.indexOf(needle);
    expect(at("node check.mjs")).toBeGreaterThan(-1);
    expect(at("node check.mjs")).toBeLessThan(at("put /aireport/staging/DATABASE_URL"));
    expect(storeBlock.match(/node check\.mjs \|\| \{[^}]*exit 1/g)).toHaveLength(2);
    // no password or URL is passed on a command line or echoed (the ALTER lines are the one printed place)
    expect(storeBlock).not.toMatch(/--value "\$/);
    expect(storeBlock).not.toMatch(/echo[^\n]*\$\{?(APP|AUTH)_URL/);
    expect(storeBlock).not.toMatch(/psql/);
  });
  it("creates the login roles without a password, so no password is typed in a SQL line by hand", () => {
    expect(guide).toContain("CREATE ROLE app_login_staging  LOGIN IN ROLE app_runtime;");
    expect(guide).not.toMatch(/CREATE ROLE[^\n]*PASSWORD/);
  });
  it("installs exactly the driver version this repository's lockfile holds, with install scripts off", () => {
    const version = lock.packages["node_modules/@neondatabase/serverless"]?.version;
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(guide).toContain(`--save-exact @neondatabase/serverless@${version}`);
    expect(guide).toContain("npm install --ignore-scripts");
  });
});

describe("the guide's connection check script", () => {
  const SECRET = "SECRETPW-9f3a1c";
  it("is present twice in the guide with the same body (laptop block and CloudShell file)", () => {
    expect(checkScript).toContain("new Pool({ connectionString: process.env.URL_UNDER_TEST })");
    const laptop = /node --input-type=module <<'EOF'\n([\s\S]*?)\nEOF\n/.exec(guide)?.[1];
    expect(laptop).toBe(checkScript);
  });
  it("on a failed connect prints one fixed line and exits 1, and never the password, host or any stack", () => {
    const r = runCheck(checkScript, `postgresql://someone:${SECRET}@localhost:1/neondb`);
    expect(r.code).toBe(1);
    expect(r.out.trim()).toBe("FAILED, SQLSTATE unknown");
    expect(r.out).not.toContain(SECRET);
    expect(r.out).not.toMatch(/localhost|someone|neondb|at \w|node_modules/);
  });
  it("keeps the pool error listener: without one, a login Neon refuses throws an unhandled error that prints the connection settings, password included", () => {
    // Seen once on 2026-12-18 against a made-up pooled host (Neon answered 28P01, the unhandled event dumped the client,
    // password included). It needs a live Neon answer, so this test pins the line, not the network behaviour.
    expect(checkScript).toMatch(/^pool\.on\("error", \(\) => \{\}\);/m);
    expect(checkScript.indexOf('pool.on("error"')).toBeLessThan(checkScript.indexOf("pool.query"));
    expect(checkScript).not.toMatch(/console\.log\([^)]*\be\.message|console\.(log|error)\(e\)|JSON\.stringify\(e/);
  });
});

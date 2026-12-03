import { describe, expect, it } from "vitest";
import { ALLOWED_ENV_NAMES, EXPECTED_CMD, FORBIDDEN_NAMES, SEARCH_ROOTS, auditConfig, auditImage, findCommand, main, safePath } from "./image-audit.mjs";

// No Docker: `docker` is a fake that answers like the real CLI for a good image and, with one switch flipped, a bad one.

const GOOD_INSPECT = {
  Config: {
    User: "10001:10001",
    Env: ["PATH=/usr/local/bin:/usr/bin", "NODE_VERSION=24.23.0", "YARN_VERSION=1.22.22", "NODE_ENV=production", "NEXT_TELEMETRY_DISABLED=1", "HOSTNAME=0.0.0.0", "PORT=3000"],
    ExposedPorts: { "3000/tcp": {} },
    Cmd: ["node", "server.js"],
  },
};
const clone = () => structuredClone(GOOD_INSPECT);
const SENTINEL = "decoy-sentinel-0123456789abcdef";

type Switches = Partial<{
  inspect: unknown;
  inspectFails: boolean;
  uid: string;
  forbidden: string[];
  owned: string[];
  writable: string[];
  sentinelInFiles: string[];
  sentinelInHistory: boolean;
}>;

function fakeDocker(sw: Switches = {}) {
  const calls: string[][] = [];
  const docker = (args: string[]) => {
    calls.push(args);
    if (args[0] === "image" && args[1] === "inspect") return { status: sw.inspectFails ? 1 : 0, stdout: sw.inspectFails ? "" : JSON.stringify([sw.inspect ?? GOOD_INSPECT]) };
    if (args[0] === "history") return { status: 0, stdout: sw.sentinelInHistory ? `RUN echo ${SENTINEL}\n` : "CMD [\"node\" \"server.js\"]\n" };
    if (args[0] === "run" && args.includes("id")) return { status: 0, stdout: `${sw.uid ?? "10001"}\n` };
    if (args[0] === "run") {
      const script = args[args.length - 1];
      if (script.startsWith("grep")) return { status: 0, stdout: (sw.sentinelInFiles ?? []).join("\n") };
      if (script.includes("-user 10001")) return { status: 0, stdout: (sw.owned ?? []).join("\n") };
      if (script.includes("-perm -0002")) return { status: 0, stdout: (sw.writable ?? []).join("\n") };
      if (script.startsWith("find")) return { status: 0, stdout: (sw.forbidden ?? []).join("\n") };
    }
    return { status: 1, stdout: "" };
  };
  return { docker, calls };
}

function audit(sw: Switches = {}, withSentinel = true) {
  const f = fakeDocker(sw);
  const lines: string[] = [];
  const r = auditImage({ image: "aireport:test", sentinel: withSentinel ? SENTINEL : undefined, docker: f.docker, log: (l) => lines.push(l) });
  return { ...r, lines, calls: f.calls };
}

describe("the image's configuration", () => {
  it("passes the image the Dockerfile builds", () => {
    expect(auditConfig(GOOD_INSPECT)).toEqual([]);
  });

  it("refuses root, no user, another uid and a user by name", () => {
    for (const user of ["", "root", "0", "0:0", "node", "10001", "1000:1000", undefined]) {
      const i = clone();
      (i.Config as { User?: string }).User = user;
      expect(auditConfig(i), String(user)).toContain("user_not_the_unprivileged_user");
    }
  });

  it("refuses any environment name that is not the base image's or the Dockerfile's", () => {
    const i = clone();
    i.Config.Env.push("EXTRA=1");
    expect(auditConfig(i)).toEqual(["environment_holds_an_unexpected_name"]);
  });

  it("flags a secret-shaped name by its name, whatever the value", () => {
    for (const name of ["DATABASE_URL", "AUTH_DATABASE_URL", "BETTER_AUTH_SECRET", "API_KEY", "DB_PASSWORD", "GITHUB_TOKEN", "AWS_ACCESS_KEY_ID", "SERVICE_CREDENTIALS", "BETTER_AUTH_URL"]) {
      const i = clone();
      i.Config.Env.push(`${name}=x`);
      expect(auditConfig(i), name).toContain("environment_holds_a_secret_shaped_name");
    }
  });

  it("allows exactly the names it lists, none of them secret-shaped", () => {
    for (const name of ALLOWED_ENV_NAMES) expect(/SECRET|PASSWORD|PASSWD|TOKEN|KEY|CREDENTIAL|DATABASE|URL/i.test(name), name).toBe(false);
  });

  it("allows only port 3000", () => {
    for (const ports of [{}, { "8080/tcp": {} }, { "3000/tcp": {}, "22/tcp": {} }, { "3000/udp": {} }]) {
      const i = clone();
      (i.Config as { ExposedPorts: unknown }).ExposedPorts = ports;
      expect(auditConfig(i), JSON.stringify(ports)).toContain("exposed_ports_are_not_only_3000");
    }
  });

  it("allows only `node server.js` as the command", () => {
    for (const cmd of [["npm", "start"], ["node", "server.js", "--inspect"], ["sh"], null, undefined]) {
      const i = clone();
      (i.Config as { Cmd: unknown }).Cmd = cmd;
      expect(auditConfig(i), JSON.stringify(cmd)).toContain("command_is_not_node_server_js");
    }
    expect(EXPECTED_CMD).toEqual(["node", "server.js"]);
  });

  it("survives an inspect result with no Config", () => {
    expect(auditConfig({})).toContain("user_not_the_unprivileged_user");
    expect(auditConfig(null)).toContain("command_is_not_node_server_js");
  });
});

describe("what it prints and searches", () => {
  it("never prints a character that could start a workflow command or break a line", () => {
    expect(safePath("/app/x\nrm::set-output\u0000é")).toBe("/app/x?rm:_set-output??");
    expect(safePath("a".repeat(300))).toHaveLength(123);
  });

  it("searches the places our code and a developer's files could be, never the certificate store", () => {
    const cmd = findCommand();
    expect(SEARCH_ROOTS).toEqual(expect.arrayContaining(["/app", "/home", "/root", "/tmp"]));
    for (const root of SEARCH_ROOTS) expect(cmd).toContain(root);
    for (const name of FORBIDDEN_NAMES) expect(cmd).toContain(`-name '${name}'`);
    expect(cmd).not.toContain("/etc");
    expect(cmd).not.toContain("/usr");
    expect(FORBIDDEN_NAMES).toEqual(expect.arrayContaining([".env", ".env.*", ".git", "*.pem", "mfa-reset.mjs", "bootstrap-owner.mjs"]));
  });
});

describe("auditing a whole image", () => {
  it("passes a clean image and prints one PASS line per check", () => {
    const r = audit();
    expect(r.ok).toBe(true);
    expect(r.findings).toEqual([]);
    expect(r.lines.every((l) => l.startsWith("PASS image."))).toBe(true);
    expect(r.lines).toHaveLength(11);
  });

  it("without a sentinel it runs the nine structural checks only", () => {
    const r = audit({}, false);
    expect(r.lines).toHaveLength(9);
    expect(r.lines.join("\n")).not.toContain("decoy");
  });

  const bad: [string, Switches, string][] = [
    ["an image that cannot be inspected", { inspectFails: true }, "inspect"],
    ["a process that runs as root", { uid: "0" }, "process_runs_as_uid_10001"],
    ["a .env file inside", { forbidden: ["/app/.env.local"] }, "no_env_file_git_test_or_owner_tooling"],
    ["application files owned by the process", { owned: ["/app/server.js"] }, "application_files_are_not_owned_by_the_process"],
    ["a world-writable application file", { writable: ["/app/server.js"] }, "no_world_writable_application_file"],
    ["the decoy secret in a file", { sentinelInFiles: ["/app/.env.local"] }, "decoy_secret_is_not_in_the_image_files"],
    ["the decoy secret in the build history", { sentinelInHistory: true }, "decoy_secret_is_not_in_the_build_history"],
  ];
  for (const [name, sw, code] of bad) {
    it(`fails on ${name}, by its code`, () => {
      const r = audit(sw);
      expect(r.ok).toBe(false);
      expect(r.findings).toContain(code);
      expect(r.lines.some((l) => l.startsWith("FAIL") && l.includes(code))).toBe(true);
    });
  }

  it("names the offending files from inside the image, whole (not cut by a map index)", () => {
    const r = audit({ forbidden: ["/app/.env.local", "/app/sub/x.test.ts"], owned: ["/app/server.js"], writable: ["/app/w"], sentinelInFiles: ["/app/.env.local"] });
    const text = r.lines.join("\n");
    expect(text).toContain("(2 found: /app/.env.local, /app/sub/x.test.ts)");
    expect(text).toContain("(1 found: /app/server.js)");
    expect(text).toContain("(1 found: /app/w)");
    expect(text).toMatch(/decoy_secret_is_not_in_the_image_files \(1 found: \/app\/\.env\.local\)/);
  });

  it("prints at most five paths of a long list", () => {
    const many = Array.from({ length: 20 }, (_, i) => `/app/f${i}`);
    const text = audit({ forbidden: many }).lines.join("\n");
    expect(text).toContain("(20 found: /app/f0, /app/f1, /app/f2, /app/f3, /app/f4)");
    expect(text).not.toContain("/app/f5");
  });

  it("fails on a configuration finding", () => {
    const i = clone();
    i.Config.Env.push("DATABASE_URL=postgres://u:p@h/db");
    const r = audit({ inspect: i });
    expect(r.ok).toBe(false);
    expect(r.findings).toEqual(expect.arrayContaining(["environment_holds_an_unexpected_name", "environment_holds_a_secret_shaped_name"]));
  });

  it("prints no environment value, no sentinel and no file content, in a clean run or any failing one", () => {
    const i = clone();
    i.Config.Env.push("DATABASE_URL=postgres://user:hunter2@host/db");
    for (const sw of [{}, { inspect: i }, { sentinelInFiles: ["/app/a"], sentinelInHistory: true }, { forbidden: ["/app/.env"] }] as Switches[]) {
      const text = audit(sw).lines.join("\n");
      expect(text).not.toContain(SENTINEL);
      expect(text).not.toContain("hunter2");
      expect(text).not.toContain("postgres://");
    }
  });

  it("passes the sentinel to the container as an environment variable, never on the command line of a script", () => {
    const r = audit();
    const scripts = r.calls.filter((c) => c.includes("sh")).map((c) => c[c.length - 1]);
    for (const s of scripts) expect(s).not.toContain(SENTINEL);
    expect(r.calls.some((c) => c.includes(`AUDIT_SENTINEL=${SENTINEL}`))).toBe(true);
  });

  it("reads the files as root (so nothing hides behind a permission) and the user id as the default user", () => {
    const r = audit();
    const runs = r.calls.filter((c) => c[0] === "run");
    for (const c of runs.filter((x) => x.includes("sh"))) expect(c[c.indexOf("--user") + 1]).toBe("0");
    const idRun = runs.find((c) => c.includes("id"));
    expect(idRun).toBeDefined();
    expect(idRun).not.toContain("--user");
  });
});

describe("the command line", () => {
  it("refuses a missing or unsafe image reference, a short sentinel and an unknown argument", () => {
    const orig = console.log;
    const out: string[] = [];
    console.log = (l: string) => out.push(l);
    try {
      expect(main([])).toBe(2);
      expect(main(["--evil"])).toBe(2);
      expect(main(["img", "--sentinel", "short"])).toBe(2);
      expect(main(["img", "--other"])).toBe(2);
    } finally {
      console.log = orig;
    }
    expect(out.length).toBe(4);
  });
});

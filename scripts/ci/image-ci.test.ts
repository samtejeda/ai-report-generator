import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Static guards on what makes the container image safe: the Dockerfile, .dockerignore, next.config.ts, Dependabot and
// .github/workflows/image.yml. They read the files as text. The image itself is proven by the `image` workflow and by
// scripts/ci/image-audit.mjs, which look at the built image.

const root = path.resolve(import.meta.dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const dockerfile = read("Dockerfile");
const dockerignore = read(".dockerignore");
const workflowRaw = read(".github/workflows/image.yml");

/** The text of one build stage: from its FROM line to the next FROM (or the end). */
function stage(name: string): string {
  const parts = dockerfile.split(/^FROM /m).slice(1);
  const found = parts.find((p) => new RegExp(`\\bAS ${name}\\b`).test(p.split("\n")[0]));
  if (!found) throw new Error(`no stage ${name}`);
  return found;
}
const noComments = (text: string) => text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
const workflow = noComments(workflowRaw);

describe("the Dockerfile", () => {
  it("pins the base image by digest (an index digest, so every architecture resolves)", () => {
    expect(dockerfile).toMatch(/^ARG NODE_IMAGE=node:24-[a-z0-9.-]+@sha256:[0-9a-f]{64}$/m);
    expect(dockerfile.match(/^FROM /gm)).toHaveLength(3);
    for (const line of dockerfile.split("\n").filter((l) => l.startsWith("FROM "))) expect(line).toMatch(/^FROM \$\{NODE_IMAGE\} AS (deps|build|runner)$/);
  });

  it("runs as the fixed unprivileged user, the last USER line of the last stage", () => {
    const runner = noComments(stage("runner"));
    const users = runner.match(/^USER .*$/gm) ?? [];
    expect(users).toEqual(["USER 10001:10001"]);
    expect(runner.indexOf("USER 10001:10001")).toBeGreaterThan(runner.indexOf("useradd"));
    expect(runner).toMatch(/useradd --system --uid 10001 .*--shell \/usr\/sbin\/nologin/);
  });

  it("holds no setting and no secret: no ARG after the base image, and only the four fixed variables in ENV", () => {
    const code = noComments(dockerfile);
    expect(code.match(/^ARG .*$/gm)).toEqual(["ARG NODE_IMAGE=" + code.match(/^ARG NODE_IMAGE=(.*)$/m)![1]]);
    const envBlocks = [...code.matchAll(/^ENV ([\s\S]*?)(?=^\S)/gm)].map((m) => m[1]);
    const names = envBlocks.flatMap((b) => [...b.matchAll(/([A-Z_]+)=/g)].map((m) => m[1]));
    expect(names.sort()).toEqual(["HOSTNAME", "NEXT_TELEMETRY_DISABLED", "NEXT_TELEMETRY_DISABLED", "NODE_ENV", "PORT"].sort());
    expect(code).not.toMatch(/SECRET|PASSWORD|TOKEN|DATABASE_URL|AUTH_DATABASE|BETTER_AUTH/i);
  });

  it("ships the traced server, the static assets and public/, and nothing else, into the runtime stage", () => {
    const runner = noComments(stage("runner"));
    const copies = runner.match(/^COPY .*$/gm) ?? [];
    expect(copies).toEqual([
      "COPY --from=build /app/.next/standalone ./",
      "COPY --from=build /app/.next/static ./.next/static",
      "COPY --from=build /app/public ./public",
    ]);
    expect(runner).not.toMatch(/COPY \. |COPY --from=deps|npm |npx /);
  });

  it("keeps the application files owned by root: only the cache directory is handed to the process", () => {
    const runner = noComments(stage("runner"));
    expect(runner).not.toMatch(/--chown/);
    expect(runner.match(/chown /g)).toHaveLength(1);
    expect(runner).toMatch(/chown 10001:10001 \/app\/\.next\/cache/);
  });

  it("starts `node server.js` on port 3000 and exposes nothing else", () => {
    const runner = noComments(stage("runner"));
    expect(runner).toMatch(/^CMD \["node", "server\.js"\]$/m);
    expect(runner.match(/^EXPOSE .*$/gm)).toEqual(["EXPOSE 3000"]);
    expect(runner).toMatch(/PORT=3000/);
    expect(runner).toMatch(/HOSTNAME=0\.0\.0\.0/);
  });

  it("runs the same supply-chain guards as CI around `npm ci`, with no lifecycle script run outside them", () => {
    const deps = noComments(stage("deps"));
    const order = ["check-lockfile-registry.mjs", "check-install-scripts.mjs lockfile", "npm ci", "check-install-scripts.mjs installed"].map((s) => deps.indexOf(s));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("builds with no runtime variable: the build stage sets nothing but the telemetry switch", () => {
    const build = noComments(stage("build"));
    expect(build.match(/^ENV .*$/gm)).toEqual(["ENV NEXT_TELEMETRY_DISABLED=1"]);
    expect(build).toMatch(/RUN npx --no-install next build/);
  });
});

describe(".dockerignore", () => {
  const lines = dockerignore.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  it("keeps every kind of environment file, history, tooling and the dependency folder out of the build", () => {
    for (const must of [".git", ".github", ".claude", ".next", "node_modules", ".env", ".env.*", "*.pem", "docs", "audit-prompts"]) expect(lines, must).toContain(must);
  });
  it("lets only .env.example through, which holds no value", () => {
    expect(lines.filter((l) => l.startsWith("!"))).toEqual(["!.env.example", "!README.md"]);
    const example = read(".env.example");
    for (const line of example.split("\n").filter((l) => /^[A-Z_]+=/.test(l))) {
      const value = line.split("=").slice(1).join("=");
      expect(value, line).not.toMatch(/postgres(ql)?:\/\/|[A-Za-z0-9+/]{32,}/);
    }
  });
});

describe("the application config and Dependabot", () => {
  it("builds a standalone server", () => {
    expect(read("next.config.ts")).toMatch(/^\s*output: "standalone",$/m);
  });
  it("watches the base image", () => {
    expect(read(".github/dependabot.yml")).toMatch(/package-ecosystem: docker\s+directory: \//);
  });
});

describe(".github/workflows/image.yml", () => {
  const steps = workflow.split(/^      - /m).slice(1);
  const step = (needle: string) => {
    const s = steps.find((x) => x.startsWith(`name: ${needle}`) || x.includes(needle));
    if (!s) throw new Error(`no step ${needle}`);
    return s;
  };
  const at = (needle: string) => workflow.indexOf(needle);

  it("can read the repository and write nothing, never from a fork, never `pull_request_target`", () => {
    expect(workflow).toMatch(/^permissions:\n  contents: read$/m);
    expect(workflow).not.toMatch(/pull_request_target|contents: write|id-token|packages: write|pull-requests: write/);
    expect(workflow).toMatch(/github\.event\.pull_request\.head\.repo\.full_name == github\.repository && github\.actor != 'dependabot\[bot\]'/);
    expect(workflow).toMatch(/^concurrency:\n  group: image-/m);
    expect(workflow).toMatch(/cancel-in-progress: true/);
  });

  it("is not triggered by a push, and is path-filtered to what goes into the image (so it cannot be a required check)", () => {
    expect(workflow).not.toMatch(/^  push:/m);
    const paths = workflow.slice(at("    paths:"), at("  workflow_dispatch:"));
    for (const p of ["Dockerfile", ".dockerignore", "next.config.ts", "package-lock.json", "scripts/ci/image-audit.mjs", "scripts/ci/smoke.mjs", ".github/workflows/image.yml"]) expect(paths).toContain(`- ${p}`);
  });

  it("holds the Neon API key in exactly three steps: the settings check, create and delete", () => {
    expect(workflow.match(/secrets\.NEON_API_KEY/g)).toHaveLength(3);
    for (const name of ["Require the CI database settings", "Create this run's image database branch", "Delete this run's image database branch"]) expect(step(name)).toContain("secrets.NEON_API_KEY");
    for (const name of ["Install", "Build the image", "Audit the image", "Smoke test of the container"]) expect(step(name)).not.toContain("NEON_API_KEY");
  });

  it("builds with no build argument, secret or environment, and uses no cache that could carry one in", () => {
    const build = step("Build the image");
    expect(build).toContain("docker build --tag aireport:ci .");
    expect(build).not.toMatch(/--build-arg|--secret|env:|--cache-from|--cache-to|--no-cache|ssh/);
  });

  it("plants the decoy before the build, removes it after (also on failure), and audits with it", () => {
    expect(at("Plant a decoy secret")).toBeLessThan(at("Build the image"));
    expect(at("Build the image")).toBeLessThan(at("Remove the decoy files"));
    expect(step("Remove the decoy files")).toContain("if: ${{ always() }}");
    expect(step("Remove the decoy files")).toContain("rm -f .env.local .env.test.local");
    expect(step("Plant a decoy secret")).toContain("::add-mask::$decoy");
    expect(step("Plant a decoy secret")).toContain(".env.local");
    expect(step("Plant a decoy secret")).toContain(".env.test.local");
    expect(step("Audit the image")).toContain('--sentinel "$IMAGE_DECOY"');
  });

  it("audits before it starts a database, smokes after the audit, and always deletes its branch", () => {
    expect(at("Audit the image")).toBeLessThan(at("Create this run's image database branch"));
    expect(at("Create this run's image database branch")).toBeLessThan(at("Smoke test of the container"));
    expect(at("Smoke test of the container")).toBeLessThan(at("Delete this run's image database branch"));
    expect(step("Delete this run's image database branch")).toContain("if: ${{ always() }}");
    expect(step("Smoke test of the container")).toContain("npm run smoke -- --image aireport:ci");
  });

  it("gives the smoke step the owner URL and the role password, and the container neither the key nor the owner URL under a name it could read", () => {
    const smoke = step("Smoke test of the container");
    expect(smoke).toContain("TEST_DATABASE_URL: ${{ env.CI_DATABASE_URL }}");
    expect(smoke).not.toMatch(/NEON_|DATABASE_URL_UNPOOLED/);
  });

  it("names its database branch with its own suffix, so it never touches another job's branch", () => {
    expect(workflow).toMatch(/NEON_BRANCH_SUFFIX: image$/m);
  });

  it("runs the same install guards as ci.yml before `npm ci`", () => {
    expect(at("check-lockfile-registry.mjs")).toBeLessThan(at("npm ci"));
    expect(at("check-install-scripts.mjs lockfile")).toBeLessThan(at("npm ci"));
  });
});

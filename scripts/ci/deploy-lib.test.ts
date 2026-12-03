import { describe, expect, it } from "vitest";
import { REQUIRED_CHECKS, currentContainer, evaluateGate, imageRef, imageTagFor, isDigest, isImageRef, latestPerName, scanBlocks, scanCounts, serviceIsActive, serviceOrigin, withImage } from "./deploy-lib.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const DIGEST = `sha256:${"a".repeat(64)}`;
const REGISTRY = "123456789012.dkr.ecr.us-east-1.amazonaws.com";
const REF = `${REGISTRY}/aireport-staging@${DIGEST}`;
const run = (name: string, conclusion: string | null = "success", extra: object = {}) => ({ name, status: conclusion === null ? "in_progress" : "completed", conclusion, id: 1, started_at: "2026-12-03T10:00:00Z", ...extra });
const green = (names = REQUIRED_CHECKS) => names.map((n) => run(n));

describe("image names", () => {
  it("tags an image sha-<first 12> and only from a full lowercase 40-hex commit id", () => {
    expect(imageTagFor(SHA)).toBe("sha-0123456789ab");
    for (const bad of ["", "abc", SHA.toUpperCase(), `${SHA}0`, "main", `${SHA.slice(0, 39)}g`, SHA.slice(0, 39), SHA.slice(0, 7), `${SHA}\n`]) expect(() => imageTagFor(bad), bad).toThrow("not_a_full_commit_sha");
  });
  it("accepts a digest only as sha256 plus 64 lowercase hex", () => {
    expect(isDigest(DIGEST)).toBe(true);
    for (const bad of ["sha256:abc", `sha1:${"a".repeat(64)}`, `sha256:${"A".repeat(64)}`, `${DIGEST}\n`, `${DIGEST} --x`, ""]) expect(isDigest(bad), bad).toBe(false);
  });
  it("builds an image reference only from a valid registry, repository and digest", () => {
    expect(imageRef({ registry: REGISTRY, repository: "aireport-staging", digest: DIGEST })).toBe(REF);
    expect(isImageRef(REF)).toBe(true);
    for (const bad of [{ registry: "evil.example.com", repository: "aireport-staging", digest: DIGEST }, { registry: REGISTRY, repository: "A B", digest: DIGEST }, { registry: REGISTRY, repository: "aireport-staging", digest: "latest" }, { registry: `${REGISTRY}/x`, repository: "r", digest: DIGEST }]) expect(() => imageRef(bad)).toThrow();
  });
  it("treats a tag reference, another registry and anything with trailing text as not a digest-pinned ECR image", () => {
    for (const bad of [`${REGISTRY}/aireport-staging:latest`, `docker.io/library/nginx@${DIGEST}`, `${REF} extra`, `${REF}\n`, `x${REF}`]) expect(isImageRef(bad), bad).toBe(false);
  });
});

describe("latestPerName", () => {
  it("lets a re-run replace the earlier result, by start time and then by id", () => {
    const m = latestPerName([run("integration", "failure", { started_at: "2026-12-03T10:00:00Z", id: 1 }), run("integration", "success", { started_at: "2026-12-03T11:00:00Z", id: 2 })]);
    expect(m.get("integration")?.conclusion).toBe("success");
    const same = latestPerName([run("a", "success", { id: 5 }), run("a", "failure", { id: 9 })]);
    expect(same.get("a")?.conclusion).toBe("failure");
  });
  it("ignores junk", () => {
    expect(latestPerName([null, 3, { id: 1 }] as unknown[]).size).toBe(0);
    expect(latestPerName("nope" as unknown).size).toBe(0);
  });
});

describe("evaluateGate", () => {
  const ok = { onCommit: green(["checks"]), onPullRequest: green() };
  it("allows a commit whose checks are green on the commit and all three on its merged pull request", () => {
    const r = evaluateGate(ok);
    expect(r.ok).toBe(true);
    expect(r.lines).toEqual(["PASS checks on the commit", "PASS checks on the pull request", "PASS dependency-review on the pull request", "PASS integration on the pull request"]);
  });
  it.each([
    ["checks failed on the commit", { onCommit: [run("checks", "failure")], onPullRequest: green() }, "FAIL checks on the commit (not_success)"],
    ["checks missing on the commit", { onCommit: [], onPullRequest: green() }, "FAIL checks on the commit (missing)"],
    ["checks still running on the commit", { onCommit: [run("checks", null)], onPullRequest: green() }, "FAIL checks on the commit (not_finished)"],
    ["integration skipped on the pull request", { onCommit: green(["checks"]), onPullRequest: [run("checks"), run("dependency-review"), run("integration", "skipped")] }, "FAIL integration on the pull request (not_success)"],
    ["dependency-review missing", { onCommit: green(["checks"]), onPullRequest: [run("checks"), run("integration")] }, "FAIL dependency-review on the pull request (missing)"],
    ["integration cancelled", { onCommit: green(["checks"]), onPullRequest: [run("checks"), run("dependency-review"), run("integration", "cancelled")] }, "FAIL integration on the pull request (not_success)"],
    ["checks failed on the pull request", { onCommit: green(["checks"]), onPullRequest: [run("checks", "failure"), run("dependency-review"), run("integration")] }, "FAIL checks on the pull request (not_success)"],
    ["no merged pull request found", { onCommit: green(["checks"]), onPullRequest: null }, "FAIL integration on the pull request (no_merged_pull_request_found)"],
  ])("refuses: %s", (_name, runs, line) => {
    const r = evaluateGate(runs as { onCommit: object[]; onPullRequest: object[] | null });
    expect(r.ok).toBe(false);
    expect(r.lines).toContain(line);
  });
  it("is satisfied only by a green run that is the newest of its name", () => {
    const stale = [run("integration", "success", { started_at: "2026-12-03T09:00:00Z", id: 1 }), run("integration", "failure", { started_at: "2026-12-03T12:00:00Z", id: 2 })];
    expect(evaluateGate({ onCommit: green(["checks"]), onPullRequest: [run("checks"), run("dependency-review"), ...stale] }).ok).toBe(false);
  });
  it("prints only fixed text: no name or value from the input other than the three required check names", () => {
    const r = evaluateGate({ onCommit: [run("evil\n::set-output name=x::y", "success")], onPullRequest: [run("integration\n::error::x", "failure")] });
    for (const line of r.lines) expect(line).toMatch(/^(PASS|FAIL) (checks|dependency-review|integration) on the (commit|pull request)( \((missing|not_finished|not_success|no_merged_pull_request_found)\))?$/);
  });
});

describe("scan results", () => {
  it("counts by severity, ignoring junk, and blocks only on critical", () => {
    expect(scanCounts({ findingSeverityCounts: { CRITICAL: 1, HIGH: 2, MEDIUM: 3, LOW: 4, INFORMATIONAL: 5, UNDEFINED: 1 } })).toEqual({ critical: 1, high: 2, medium: 3, low: 4, other: 6 });
    expect(scanCounts(undefined)).toEqual({ critical: 0, high: 0, medium: 0, low: 0, other: 0 });
    expect(scanCounts({ findingSeverityCounts: { CRITICAL: "9", HIGH: -1, LOW: 1.5 } })).toEqual({ critical: 0, high: 0, medium: 0, low: 0, other: 0 });
    expect(scanBlocks(scanCounts({ findingSeverityCounts: { CRITICAL: 1 } }))).toBe(true);
    expect(scanBlocks(scanCounts({ findingSeverityCounts: { HIGH: 40 } }))).toBe(false);
  });
});

const described = (over: object = {}) => ({
  service: {
    status: { statusCode: "ACTIVE" },
    activeConfigurations: [
      {
        primaryContainer: { image: REF, containerPort: 3000, environment: [{ name: "INFERENCE_MODE", value: "stub" }], secrets: [{ name: "DATABASE_URL", valueFrom: "arn:aws:ssm:us-east-1:123456789012:parameter/aireport/staging/DATABASE_URL" }] },
        ingressPaths: [{ accessType: "PUBLIC", endpoint: "aireport-staging-ab12.ecs.us-east-1.on.aws" }],
        ...over,
      },
    ],
  },
});

describe("the service description", () => {
  it("returns the running container and replaces only its image", () => {
    const c = currentContainer(described());
    const next = `${REGISTRY}/aireport-staging@sha256:${"b".repeat(64)}`;
    const updated = withImage(c, next);
    expect(updated.image).toBe(next);
    expect({ ...updated, image: REF }).toEqual(c);
    expect(c.image).toBe(REF); // the input is not modified
  });
  it("refuses a description without a container or a port, and an image that is not a digest-pinned ECR reference", () => {
    expect(() => currentContainer({})).toThrow("no_active_container");
    expect(() => currentContainer({ service: { activeConfigurations: [{ primaryContainer: { image: "" } }] } })).toThrow("no_active_container");
    expect(() => withImage({ image: REF }, REF)).toThrow("container_has_no_port");
    for (const bad of ["nginx:latest", `${REGISTRY}/r:tag`, `${REF} --x`]) expect(() => withImage({ image: REF, containerPort: 3000 }, bad), bad).toThrow("bad_image_ref");
  });
  it("gives the public origin as https and only for an Express address", () => {
    expect(serviceOrigin(described())).toBe("https://aireport-staging-ab12.ecs.us-east-1.on.aws");
    expect(serviceOrigin(described({ ingressPaths: [{ accessType: "PUBLIC", endpoint: "https://aireport-staging-ab12.ecs.us-east-1.on.aws/" }] }))).toBe("https://aireport-staging-ab12.ecs.us-east-1.on.aws");
    for (const bad of ["evil.example.com", "x.on.aws", "a.ecs.us-east-1.on.aws.evil.com", "a.ecs.us-east-1.on.aws/path", "http://a.ecs.us-east-1.on.aws"]) expect(() => serviceOrigin(described({ ingressPaths: [{ accessType: "PUBLIC", endpoint: bad }] })), bad).toThrow();
    expect(() => serviceOrigin(described({ ingressPaths: [{ accessType: "PRIVATE", endpoint: "a.ecs.us-east-1.on.aws" }] }))).toThrow("no_public_endpoint");
  });
  it("knows when the service is ACTIVE", () => {
    expect(serviceIsActive(described())).toBe(true);
    expect(serviceIsActive({ service: { status: { statusCode: "DRAINING" } } })).toBe(false);
    expect(serviceIsActive({})).toBe(false);
  });
});

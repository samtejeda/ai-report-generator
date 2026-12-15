// Pure helpers for .github/workflows/deploy-staging.yml and rollback-staging.yml: no network, no environment,
// no file access, so every rule below is unit-tested (deploy-lib.test.ts) without AWS or GitHub.
//
// The Actions log is public: nothing here returns a secret, and every value that ends up in a log line or in
// $GITHUB_OUTPUT is validated against a closed pattern first (a hostile value cannot inject a workflow command).

/** The three checks that are required on `main`; a deploy needs all three green for the commit's pull request. */
export const REQUIRED_CHECKS = ["checks", "dependency-review", "integration"];

const FULL_SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const REGISTRY = /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com$/;
const REPOSITORY = /^[a-z0-9][a-z0-9._/-]{1,255}$/;
// The address Express Mode gives a service: https://<name>.ecs.<region>.on.aws
const EXPRESS_HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.ecs\.[a-z0-9-]+\.on\.aws$/;

/** @param {string} sha full 40-character commit id; @returns {string} `sha-<first 12>` (the image tag) */
export function imageTagFor(sha) {
  if (!FULL_SHA.test(String(sha))) throw new Error("not_a_full_commit_sha");
  return `sha-${sha.slice(0, 12)}`;
}

export const isDigest = (value) => DIGEST.test(String(value));

const IMAGE_REF = /^[0-9]{12}\.dkr\.ecr\.[a-z0-9-]+\.amazonaws\.com\/[a-z0-9][a-z0-9._/-]*@sha256:[0-9a-f]{64}$/;
/** An ECR image reference pinned by digest: the only form a deploy or a rollback will send to the service. */
export const isImageRef = (value) => IMAGE_REF.test(String(value));

/** @returns {string} `<registry>/<repository>@<digest>`; every part validated, so a bad value cannot reach the service. */
export function imageRef({ registry, repository, digest }) {
  if (!REGISTRY.test(String(registry))) throw new Error("bad_registry");
  if (!REPOSITORY.test(String(repository))) throw new Error("bad_repository");
  if (!isDigest(digest)) throw new Error("bad_digest");
  return `${registry}/${repository}@${digest}`;
}

/**
 * The newest run of each check name wins (a re-run replaces the earlier result).
 * @param {{ name: string, status?: string, conclusion?: string | null, id?: number, completed_at?: string | null, started_at?: string | null }[]} runs
 */
export function latestPerName(runs) {
  const latest = new Map();
  for (const run of Array.isArray(runs) ? runs : []) {
    if (!run || typeof run.name !== "string") continue;
    const stamp = String(run.started_at ?? run.completed_at ?? "");
    const prev = latest.get(run.name);
    if (!prev || stamp > prev.stamp || (stamp === prev.stamp && Number(run.id ?? 0) > Number(prev.run.id ?? 0))) latest.set(run.name, { run, stamp });
  }
  return new Map([...latest].map(([name, { run }]) => [name, run]));
}

const passed = (run) => run?.status === "completed" && run?.conclusion === "success";

/**
 * Decides whether a commit may be deployed. Fails closed: a missing check, a skipped one, a pending one and a
 * failed one all say no. `checks` must be green on the commit itself (the push run on `main`); the other two run
 * only on the pull request (the suites do not run on a push to `main`), so they are read from the head commit of
 * the pull request that was merged into this commit. A required check that exists on neither is "missing".
 * @param {{ onCommit: object[], onPullRequest: object[] | null }} runs `onPullRequest` is null when no merged pull request was found
 * @returns {{ ok: boolean, lines: string[] }} fixed lines only (no names from the input other than the three required ones)
 */
export function evaluateGate({ onCommit, onPullRequest }) {
  const commit = latestPerName(onCommit);
  const pr = onPullRequest ? latestPerName(onPullRequest) : new Map();
  const lines = [];
  let ok = true;
  for (const name of REQUIRED_CHECKS) {
    // `checks` is required on the commit itself AND on the pull request; the other two only exist on the pull request.
    const sources = name === "checks" ? [["commit", commit.get(name)], ["pull request", pr.get(name)]] : [["pull request", pr.get(name)]];
    for (const [where, run] of sources) {
      let verdict = "ok";
      if (where === "pull request" && onPullRequest === null) verdict = "no_merged_pull_request_found";
      else if (!run) verdict = "missing";
      else if (run.status !== "completed") verdict = "not_finished";
      else if (!passed(run)) verdict = "not_success";
      if (verdict !== "ok") ok = false;
      lines.push(`${verdict === "ok" ? "PASS" : "FAIL"} ${name} on the ${where}${verdict === "ok" ? "" : ` (${verdict})`}`);
    }
  }
  return { ok, lines };
}

/**
 * ECR's basic scan findings by severity.
 * @param {{ findingSeverityCounts?: Record<string, number> } | undefined} findings `imageScanFindings` from describe-image-scan-findings
 * @returns {{ critical: number, high: number, medium: number, low: number, other: number }}
 */
export function scanCounts(findings) {
  const raw = findings?.findingSeverityCounts ?? {};
  const n = (key) => (Number.isInteger(raw[key]) && raw[key] > 0 ? raw[key] : 0);
  const known = ["CRITICAL", "HIGH", "MEDIUM", "LOW"];
  const other = Object.entries(raw).filter(([key]) => !known.includes(key)).reduce((sum, [, v]) => sum + (Number.isInteger(v) && v > 0 ? v : 0), 0);
  return { critical: n("CRITICAL"), high: n("HIGH"), medium: n("MEDIUM"), low: n("LOW"), other };
}

/** A critical finding stops a deploy (the image stays in ECR); nothing else does. */
export const scanBlocks = (counts) => counts.critical > 0;

const SINGLE_MANIFEST_TYPES = ["application/vnd.docker.distribution.manifest.v2+json", "application/vnd.oci.image.manifest.v1+json"];
const INDEX_TYPES = ["application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json"];

/**
 * What a registry would hold for an image, from its manifest media type. ECR basic scanning accepts a single-platform
 * manifest only; an image index (what a build with provenance or SBOM attestations pushes) "cannot be scanned".
 * @param {unknown} mediaType text from `docker image inspect` (.Descriptor.mediaType) or from ECR (imageManifestMediaType)
 * @returns {"manifest" | "index" | "unknown"} anything else, including empty text or "None", is "unknown"
 */
export function manifestKind(mediaType) {
  const type = String(mediaType ?? "").trim();
  if (SINGLE_MANIFEST_TYPES.includes(type)) return "manifest";
  if (INDEX_TYPES.includes(type)) return "index";
  return "unknown";
}

/**
 * The error code from an AWS CLI failure message ("An error occurred (ScanNotFoundException) when calling the ..."),
 * and nothing else from it: the rest of the message can hold an account id or an ARN.
 * @param {unknown} message the CLI's standard error text
 * @returns {string} the code (letters and digits, at most 64), or "unknown"
 */
export function awsErrorCode(message) {
  const match = /An error occurred \(([A-Za-z0-9]{1,64})\) when calling/.exec(String(message ?? ""));
  return match ? match[1] : "unknown";
}

/**
 * The service's current container configuration, from `describe-express-gateway-service`.
 * @param {any} described parsed output
 * @returns {any} the first active configuration's primaryContainer
 */
export function currentContainer(described) {
  const container = described?.service?.activeConfigurations?.[0]?.primaryContainer;
  if (!container || typeof container.image !== "string" || !container.image) throw new Error("no_active_container");
  return container;
}

/**
 * The same container configuration with only the image replaced. The update call takes the whole container, so the
 * port, the plain settings and the secret ARNs are carried over untouched; a missing port means the description was
 * not the service we expect, and nothing is sent.
 * @param {any} container
 * @param {string} newImage a ref from imageRef()
 */
export function withImage(container, newImage) {
  if (!container || !Number.isInteger(container.containerPort)) throw new Error("container_has_no_port");
  if (!isImageRef(newImage)) throw new Error("bad_image_ref");
  return { ...structuredClone(container), image: newImage };
}

/** @returns {string} the service's public origin, `https://<host>`; refuses anything that is not an Express address. */
export function serviceOrigin(described) {
  const endpoint = described?.service?.activeConfigurations?.[0]?.ingressPaths?.find((p) => p?.accessType === "PUBLIC")?.endpoint;
  if (typeof endpoint !== "string") throw new Error("no_public_endpoint");
  const host = endpoint.replace(/^https:\/\//, "").replace(/\/+$/, "");
  if (!EXPRESS_HOST.test(host)) throw new Error("not_an_express_address");
  return `https://${host}`;
}

/** The service reports ACTIVE and no deployment is pending. */
export const serviceIsActive = (described) => described?.service?.status?.statusCode === "ACTIVE";

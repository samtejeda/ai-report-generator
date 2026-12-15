import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Static guards on the deploy workflows and their one local action. They read the files as text (there is no YAML
// parser in this repository, on purpose). What they pin is the shape that keeps the AWS credential away from code that
// installs packages and the service away from `push_only`; the workflows themselves can only be run with AWS.

const root = path.resolve(import.meta.dirname, "../..");
const read = (rel: string) => fs.readFileSync(path.join(root, rel), "utf8");
const noComments = (text: string) => text.split("\n").filter((l) => !l.trim().startsWith("#")).join("\n");
const deploy = noComments(read(".github/workflows/deploy-staging.yml"));
const rollback = noComments(read(".github/workflows/rollback-staging.yml"));
const action = noComments(read(".github/actions/smoke-staging/action.yml"));
const guide = read("docs/AWS-STAGING-SETUP.md");

/** The text of one job: from `  <name>:` under `jobs:` to the next job (or the end). */
function job(workflow: string, name: string): string {
  const jobs = workflow.slice(workflow.indexOf("\njobs:\n") + 1);
  const parts = jobs.split(/^  (?=[a-z][a-z-]*:\n)/m).slice(1);
  const found = parts.find((p) => p.startsWith(`${name}:\n`));
  if (!found) throw new Error(`no job ${name}`);
  return found;
}
const jobNames = (workflow: string) => [...workflow.slice(workflow.indexOf("\njobs:\n")).matchAll(/^  ([a-z][a-z-]*):\n/gm)].map((m) => m[1]);

const AWS_ACTION = "aws-actions/configure-aws-credentials@dc15517bef6b1d2dbba9c6871a971c61ecfbc08e";

describe("deploy-staging.yml: triggers and permissions", () => {
  it("runs only when someone dispatches it, with the two documented inputs", () => {
    expect(deploy).toMatch(/^on:\n  workflow_dispatch:\n/m);
    expect(deploy).not.toMatch(/^  (push|pull_request|pull_request_target|schedule|workflow_run|workflow_call):/m);
    expect(deploy).toMatch(/mode:\n(?:.*\n)*?        default: push_only\n(?:.*\n)*?        options:\n          - push_only\n          - deploy/);
    expect(deploy).toMatch(/migrations_done:\n(?:.*\n)*?        type: boolean\n(?:.*\n)*?        default: false/);
  });
  it("holds read-only permissions at the top and never cancels a running deploy", () => {
    expect(deploy).toMatch(/^permissions:\n  contents: read\n/m);
    expect(deploy).toMatch(/^concurrency:\n  group: deploy-staging\n  cancel-in-progress: false/m);
    expect(deploy).not.toMatch(/contents: write|packages: write|pull-requests: write|actions: write|id-token: write\n(?:.*\n)*?jobs:/);
  });
  it("has exactly these jobs", () => {
    expect(jobNames(deploy)).toEqual(["gate", "build", "release", "verify", "rollback", "verify-rollback"]);
  });
});

describe("deploy-staging.yml: who holds the AWS credential", () => {
  const withCredential = ["release", "rollback"];
  it("only `release` and `rollback` may mint an OIDC token, and both sit in the staging environment", () => {
    for (const name of jobNames(deploy)) {
      const text = job(deploy, name);
      const holds = withCredential.includes(name);
      expect(/id-token: write/.test(text), `${name} id-token`).toBe(holds);
      expect(/^    environment: staging$/m.test(text), `${name} environment`).toBe(holds);
      expect(text.includes(AWS_ACTION), `${name} aws action`).toBe(holds);
    }
  });
  it("pins the AWS action to a commit, and uses no long-lived key anywhere", () => {
    expect(deploy.match(/aws-actions\/configure-aws-credentials@/g)).toHaveLength(2);
    for (const use of deploy.match(/aws-actions\/[a-z-]+@\S+/g) ?? []) expect(use).toBe(AWS_ACTION);
    expect(deploy).not.toMatch(/AWS_ACCESS_KEY|AWS_SECRET|aws-access-key-id|aws-secret-access-key|aws-session-token/i);
    expect(deploy).not.toMatch(/secrets\.AWS|vars\.AWS_(ACCESS|SECRET)/);
  });
  it("sets session tagging off and masks the account id (the trust policy allows AssumeRoleWithWebIdentity only)", () => {
    expect(deploy.match(/role-skip-session-tagging: true/g)).toHaveLength(2);
    expect(deploy.match(/mask-aws-account-id: true/g)).toHaveLength(2);
    expect(deploy.match(/role-duration-seconds: 3600/g)).toHaveLength(2);
  });
  it("never runs npm in a job that holds the credential, and never installs anything there", () => {
    for (const name of withCredential) {
      const text = job(deploy, name);
      expect(text, name).not.toMatch(/\bnpm\b|\bnpx\b|\bpnpm\b|\byarn\b|pip install|apt-get|curl[^\n]*\|/);
      expect(text, name).not.toContain("./.github/actions/smoke-staging");
    }
  });
  it("hands the AWS credential no repository secret, and the CI Neon secrets only to build steps", () => {
    for (const name of [...withCredential, "gate", "verify", "verify-rollback"]) expect(job(deploy, name), name).not.toMatch(/secrets\.(?!GITHUB_TOKEN)/);
    expect(job(deploy, "build").match(/secrets\.NEON_API_KEY/g)).toHaveLength(3);
    const build = job(deploy, "build");
    for (const needle of ["Install", "Build the image (linux/amd64, one plain manifest)", "Audit the image", "Smoke test of the container"]) {
      const step = build.split(/^      - /m).find((x) => x.startsWith(`name: ${needle}`));
      expect(step, needle).toBeDefined();
      expect(step!).not.toContain("NEON_API_KEY");
    }
  });
  it("the build and the checks have no OIDC permission and no environment", () => {
    for (const name of ["gate", "build", "verify", "verify-rollback"]) {
      const text = job(deploy, name);
      expect(text, name).not.toMatch(/id-token|environment:/);
    }
  });
});

describe("deploy-staging.yml: the gate and the build", () => {
  it("checks the commit before anything is built, with the token on stdin and read-only permissions", () => {
    const gate = job(deploy, "gate");
    expect(gate).toMatch(/permissions:\n      contents: read\n      checks: read\n      pull-requests: read/);
    expect(gate).toContain("printf '%s' \"$GH_TOKEN\" | node scripts/ci/deploy-gate.mjs");
    expect(gate).not.toMatch(/--token|GH_TOKEN=.*node/);
    expect(job(deploy, "build")).toMatch(/needs: gate/);
    expect(job(deploy, "release")).toMatch(/needs: \[gate, build\]/);
  });
  it("a deploy needs the migrations box, checked in the first job (before any build minute is spent)", () => {
    const gate = job(deploy, "gate");
    expect(gate.indexOf("migrations_done")).toBeGreaterThan(-1);
    expect(gate.indexOf("migrations_done")).toBeLessThan(gate.indexOf("actions/checkout"));
    expect(gate).toContain("inputs.mode == 'deploy' && !inputs.migrations_done");
  });
  it("builds amd64 from the gated commit, with no build argument or secret, audits it, and smoke-tests the container before saving it", () => {
    const build = job(deploy, "build");
    expect(build).toContain("docker build --platform linux/amd64 --provenance=false --sbom=false --tag aireport:deploy .");
    expect(build).not.toMatch(/--build-arg|--secret|--cache-from|--cache-to|--no-cache/);
    expect(build).toContain("ref: ${{ needs.gate.outputs.sha }}");
    const at = (needle: string) => build.indexOf(needle);
    expect(at("Plant a decoy secret")).toBeLessThan(at("Build the image"));
    expect(at("Build the image")).toBeLessThan(at("Remove the decoy files"));
    expect(build).toMatch(/Remove the decoy files\n        if: \$\{\{ always\(\) \}\}/);
    expect(at("The image is amd64")).toBeLessThan(at("The image is one plain manifest, not an index"));
    expect(at("The image is one plain manifest, not an index")).toBeLessThan(at("Audit the image"));
    expect(at("Audit the image")).toBeLessThan(at("Create this run's deploy database branch"));
    expect(at("Smoke test of the container")).toBeLessThan(at("Save the tested image"));
    expect(build).toContain('--sentinel "$IMAGE_DECOY"');
    expect(build).toContain("npm run smoke -- --image aireport:deploy");
    expect(build).toMatch(/Delete this run's deploy database branch\n        if: \$\{\{ always\(\) \}\}/);
    expect(build).toMatch(/NEON_BRANCH_SUFFIX: deploy$/m);
  });
  it("every checkout drops the stored token", () => {
    const checkouts = deploy.match(/uses: actions\/checkout@v7\n(?:        with:\n(?:          .*\n)*)?/g) ?? [];
    expect(checkouts.length).toBe(6);
    for (const c of checkouts) expect(c).toContain("persist-credentials: false");
  });
});

describe("deploy-staging.yml: release (push, scan, deploy)", () => {
  const release = job(deploy, "release");
  it("pushes only the image that was tested, by the commit's tag, never `latest`, never over an existing tag", () => {
    expect(release).toContain('[ "$loaded" = "$TESTED_ID" ]');
    expect(release.indexOf("Load the image and check it is the tested one")).toBeLessThan(release.indexOf("configure-aws-credentials"));
    expect(release.indexOf("configure-aws-credentials")).toBeLessThan(release.indexOf("docker push"));
    expect(release.match(/docker push/g)).toHaveLength(1);
    expect(release).toContain('docker tag aireport:deploy "$registry/$ECR_REPOSITORY:$TAG"');
    expect(release).not.toMatch(/:latest|--force|ecr put-image/);
    expect(release).toContain("aws ecr describe-images --repository-name \"$ECR_REPOSITORY\" --image-ids \"imageTag=$TAG\" > /dev/null 2>&1");
  });
  it("pushes one plain manifest, never an image index: attestations are off, and the media type is read before anything is pushed", () => {
    // ECR's basic scan refuses an index ("cannot be scanned"), and a tag is immutable, so the type is proven before the push.
    const build = job(deploy, "build");
    expect(build).toMatch(/docker build [^\n]*--provenance=false[^\n]*--sbom=false/);
    const buildStep = build.slice(build.indexOf("The image is one plain manifest, not an index"), build.indexOf("Audit the image"));
    expect(buildStep).toContain("docker image inspect --format '{{if .Descriptor}}{{.Descriptor.mediaType}}{{end}}' aireport:deploy | node scripts/ci/deploy-tools.mjs manifest-kind");
    expect(buildStep).toContain('[ "$kind" = "manifest" ]'); // an index AND an unreadable type both stop the build
    expect(buildStep).toContain("exit 1");
    // the same proof on the image `release` loaded, before it logs in to AWS and long before `docker push`
    const loadStep = release.slice(release.indexOf("Load the image and check it is the tested one"), release.indexOf("configure-aws-credentials"));
    expect(loadStep).toContain("docker image inspect --format '{{if .Descriptor}}{{.Descriptor.mediaType}}{{end}}' aireport:deploy | node scripts/ci/deploy-tools.mjs manifest-kind");
    expect(loadStep).toContain('[ "$kind" = "manifest" ]');
    // what is stored under the tag (just pushed, or there from an earlier run) is checked too, and an index fails the job
    expect(release).toContain("--query 'imageDetails[0].imageManifestMediaType' --output text | node scripts/ci/deploy-tools.mjs manifest-kind");
    expect(release).toContain('[ "$stored" != "index" ]');
    expect(release.indexOf('[ "$stored" != "index" ]')).toBeLessThan(release.indexOf("Wait for the ECR scan"));
    expect(release.indexOf("docker push")).toBeLessThan(release.indexOf('[ "$stored" != "index" ]'));
  });
  it("the scan wait shows the AWS error code (and only the code) when it gets no status, instead of hiding the error", () => {
    const wait = release.slice(release.indexOf("Wait for the ECR scan"), release.indexOf("Read the running service"));
    expect(wait).not.toMatch(/2>\s*\/dev\/null/);
    expect(wait).not.toMatch(/\|\|\s*true/);
    expect(wait).toContain('2> "$RUNNER_TEMP/scan-error.txt"');
    expect(wait).toContain('node scripts/ci/deploy-tools.mjs aws-error-code < "$RUNNER_TEMP/scan-error.txt"');
    expect(wait).toContain('status="UNAVAILABLE (AWS error: ${code:-none})"');
    expect(wait).not.toContain("NOT_STARTED");
    // the error text itself goes nowhere: no `cat`, no echo of the file, no second redirect of it
    expect(wait).not.toMatch(/cat\s+"?\$RUNNER_TEMP|echo[^\n]*scan-error/);
    expect(wait).toContain('rm -f "$RUNNER_TEMP/scan-error.txt"');
  });
  it("waits for the scan, prints only counts, and fails the job on CRITICAL or a missing scan, before any service call", () => {
    expect(release).toContain("scripts/ci/deploy-tools.mjs scan-counts");
    expect(release).toMatch(/\[ "\$rc" -eq 0 \] \|\| \{ echo "::error::The scan did not complete, or found a CRITICAL/);
    expect(release.indexOf("Wait for the ECR scan")).toBeLessThan(release.indexOf("update-express-gateway-service"));
    expect(release.indexOf("Wait for the ECR scan")).toBeLessThan(release.indexOf("describe-express-gateway-service"));
  });
  it("push_only never touches the service: every call that reads or changes it is behind `inputs.mode == 'deploy'`", () => {
    const steps = release.split(/^      - /m).slice(1);
    const touching = steps.filter((s) => /express-gateway-service|SERVICE_ARN/.test(s.replace(/^name:.*\n/, "").replace(/env:\n(?:          .*\n)*/g, "")));
    expect(touching.length).toBeGreaterThanOrEqual(3);
    for (const s of touching) expect(s, s.split("\n")[0]).toMatch(/if: \$\{\{ inputs\.mode == 'deploy'/);
  });
  it("updates by digest-pinned image only, carries the rest of the container over, and marks the update as submitted before it waits", () => {
    expect(release).toContain('node scripts/ci/deploy-tools.mjs container "$IMAGE_REF" < described.json > container.json');
    expect(release).toContain('update-express-gateway-service --service-arn "$SERVICE_ARN" --primary-container file://container.json');
    const update = release.slice(release.indexOf("Point the service at the new image"));
    expect(update.indexOf("updated=true")).toBeGreaterThan(update.indexOf("update-express-gateway-service"));
    expect(update.indexOf("updated=true")).toBeLessThan(update.indexOf("Wait for the service to run the new image"));
  });
  it("exports digests and an origin only, never an image reference (it holds the masked account id)", () => {
    const outputs = release.slice(release.indexOf("    outputs:"), release.indexOf("    steps:"));
    expect(outputs).toContain("digest: ${{ steps.push.outputs.digest }}");
    expect(outputs).toContain("previous_digest:");
    expect(outputs).not.toMatch(/image_ref|previous_image|registry/);
    expect(release).toContain('echo "IMAGE_REF=$(node scripts/ci/deploy-tools.mjs image-ref');
    expect(release).not.toMatch(/image_ref=.*GITHUB_OUTPUT|registry=.*GITHUB_OUTPUT/);
  });
});

describe("deploy-staging.yml: verify and rollback", () => {
  it("verifies the public address with the local action, in a job with no credential, only after a deploy", () => {
    const verify = job(deploy, "verify");
    expect(verify).toContain("uses: ./.github/actions/smoke-staging");
    expect(verify).toMatch(/if: \$\{\{ inputs\.mode == 'deploy' && needs\.release\.result == 'success' && needs\.release\.outputs\.origin != '' \}\}/);
  });
  it("rolls back when the update was submitted and verify did not pass, only in deploy mode, to the digest read before the update", () => {
    const rb = job(deploy, "rollback");
    expect(rb).toMatch(/needs: \[release, verify\]/);
    expect(rb).toContain("always() && inputs.mode == 'deploy' && needs.release.outputs.updated == 'true' && needs.verify.result != 'success'");
    expect(rb).toContain("PREVIOUS_DIGEST: ${{ needs.release.outputs.previous_digest }}");
    expect(rb).toContain('deploy-tools.mjs image-ref "${account}.dkr.ecr.${AWS_REGION}.amazonaws.com" "$ECR_REPOSITORY" "$PREVIOUS_DIGEST"');
    expect(job(deploy, "verify-rollback")).toMatch(/needs: \[release, rollback\]\n    if: \$\{\{ needs\.rollback\.result == 'success' \}\}/);
  });
});

describe("rollback-staging.yml", () => {
  it("is dispatch-only, main-only, one required digest input, and shares the deploy lock", () => {
    expect(rollback).toMatch(/^on:\n  workflow_dispatch:\n    inputs:\n      image_digest:/m);
    expect(rollback).not.toMatch(/^  (push|pull_request|pull_request_target|schedule|workflow_run|workflow_call):/m);
    expect(rollback).toMatch(/^permissions:\n  contents: read\n/m);
    expect(rollback).toMatch(/group: deploy-staging\n  cancel-in-progress: false/);
    expect(job(rollback, "rollback")).toContain("if: ${{ github.ref == 'refs/heads/main' }}");
  });
  it("validates the digest before it asks AWS for anything, and only an image already in ECR is used", () => {
    const text = job(rollback, "rollback");
    expect(text.indexOf("digest-ok")).toBeLessThan(text.indexOf("configure-aws-credentials"));
    expect(text).toContain('ecr describe-images --repository-name "$ECR_REPOSITORY" --image-ids "imageDigest=$TARGET_DIGEST"');
    expect(text).toContain('deploy-tools.mjs image-ref');
  });
  it("holds the credential only in the rollback job, which runs no npm; the check has none", () => {
    const text = job(rollback, "rollback");
    expect(text).toContain(AWS_ACTION);
    expect(text).toContain("environment: staging");
    expect(text).not.toMatch(/\bnpm\b|\bnpx\b/);
    expect(text).toMatch(/role-skip-session-tagging: true/);
    const verify = job(rollback, "verify");
    expect(verify).not.toMatch(/id-token|environment:|secrets\./);
    expect(verify).toContain("uses: ./.github/actions/smoke-staging");
    expect(rollback).not.toMatch(/AWS_ACCESS_KEY|AWS_SECRET|secrets\.AWS/i);
  });
});

describe("the local smoke action", () => {
  it("runs the supply-chain guards, then npm ci, then the read-only smoke test, and takes no secret", () => {
    expect(action.indexOf("check-lockfile-registry.mjs")).toBeLessThan(action.indexOf("run: npm ci"));
    expect(action.indexOf("check-install-scripts.mjs lockfile")).toBeLessThan(action.indexOf("run: npm ci"));
    expect(action).toContain('npm run smoke -- --base "$SMOKE_URL" --read-only');
    expect(action).not.toMatch(/secrets\.|AWS_|id-token/);
  });
});

describe("the AWS trust policy in the setup guide", () => {
  // This repository sends GitHub's ID-based OIDC subject (use_immutable_subject: true), so a trust policy written with the
  // name form never matches and the first deploy fails with "Not authorized to perform sts:AssumeRoleWithWebIdentity".
  const NAME_FORM = "repo:samtejeda/ai-report-generator:environment:staging";
  it("trusts the ID-based subject for the staging environment, written with placeholders", () => {
    expect(guide).toContain('"token.actions.githubusercontent.com:sub": "repo:samtejeda@${OWNER_ID}/ai-report-generator@${REPO_ID}:environment:staging"');
    expect(guide).toContain("`Not authorized to perform sts:AssumeRoleWithWebIdentity`");
    expect(guide).toContain("actions/oidc/customization/sub");
    expect(guide).toMatch(/\.owner\.id, \.id/);
  });
  it("never shows the name form as the thing to trust, in the guide or in a workflow", () => {
    for (const [name, text] of [["guide", guide], ["deploy-staging", read(".github/workflows/deploy-staging.yml")], ["rollback-staging", read(".github/workflows/rollback-staging.yml")]] as const) {
      expect(text, name).not.toContain(NAME_FORM);
    }
  });
  it("commits no real owner or repository id anywhere it is mentioned", () => {
    for (const [name, text] of [["guide", guide], ["deploy-staging", read(".github/workflows/deploy-staging.yml")], ["runbook", read("docs/RUNBOOK.md")]] as const) {
      expect(text, name).not.toMatch(/samtejeda@\d|ai-report-generator@\d/);
      expect(text, name).not.toMatch(/(?:OWNER_ID|REPO_ID)=\d/);
    }
  });
});

describe("what the workflows depend on", () => {
  it("only reads GitHub variables that the setup guide has Sam create, under the same names", () => {
    const used = new Set([...(deploy + rollback).matchAll(/vars\.([A-Z_]+)/g)].map((m) => m[1]));
    expect([...used].sort()).toEqual(["AWS_DEPLOY_ROLE_ARN", "AWS_REGION", "ECR_REPOSITORY", "ECS_SERVICE_ARN"]);
    for (const name of used) expect(guide, name).toContain(`\`${name}\``);
  });
  it("names no AWS region: the region is the GitHub variable AWS_REGION (Ohio, us-east-2, set by the setup guide), so moving it is a variable change", () => {
    for (const [name, text] of [["deploy-staging", deploy], ["rollback-staging", rollback], ["smoke-staging", action]] as const) {
      expect(text, name).not.toMatch(/\b(?:us|eu|ap|ca|sa|me|af|il|mx)-[a-z]+-\d\b/);
    }
    for (const file of ["deploy-lib.mjs", "deploy-gate.mjs", "deploy-tools.mjs"]) {
      const code = read(`scripts/ci/${file}`).split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
      expect(code, file).not.toMatch(/\b(?:us|eu|ap|ca|sa|me|af|il|mx)-[a-z]+-\d\b/);
    }
  });
  it("only calls scripts that exist, and the three new scripts read no environment variable", () => {
    for (const script of new Set([...(deploy + rollback + action).matchAll(/scripts\/ci\/([a-z-]+\.mjs)/g)].map((m) => m[1]))) expect(fs.existsSync(path.join(root, "scripts/ci", script)), script).toBe(true);
    for (const file of ["deploy-lib.mjs", "deploy-gate.mjs", "deploy-tools.mjs"]) {
      const code = read(`scripts/ci/${file}`).split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
      expect(code, file).not.toMatch(/process\.env/);
    }
  });
});

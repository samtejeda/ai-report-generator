// Small JSON helpers the deploy workflows call between AWS CLI commands, so the rules live in tested code
// (deploy-lib.mjs) and not in shell. Reads JSON on stdin, writes ONE validated value to stdout, nothing else.
// No environment variable, no network, no file. Exit 0 ok, 1 refused (stdout empty), 2 usage.
//
//   node scripts/ci/deploy-tools.mjs tag <40 hex sha>                        -> sha-<12>
//   node scripts/ci/deploy-tools.mjs digest-ok <sha256:...>                  -> the digest, or exit 1
//   node scripts/ci/deploy-tools.mjs image-ref <registry> <repository> <digest>              -> <registry>/<repository>@<digest>
//   node scripts/ci/deploy-tools.mjs scan-counts       (stdin: imageScanFindings)           -> `critical=N high=N medium=N low=N other=N`; exit 1 when critical > 0
//   node scripts/ci/deploy-tools.mjs current-image     (stdin: describe-express-gateway-service) -> the running image ref (digest-pinned ECR form only, else exit 1)
//   node scripts/ci/deploy-tools.mjs container <new image ref> (stdin: describe...)         -> the container JSON for update, only the image replaced
//   node scripts/ci/deploy-tools.mjs origin            (stdin: describe...)                  -> https://<express address>
//   node scripts/ci/deploy-tools.mjs manifest-kind    (stdin: a manifest media type)         -> manifest | index | unknown (always exit 0; the workflow decides)
//   node scripts/ci/deploy-tools.mjs aws-error-code   (stdin: the AWS CLI's error text)      -> only the error code, or `unknown`
//   node scripts/ci/deploy-tools.mjs active            (stdin: describe...)                  -> exit 0 when the service is ACTIVE, else 1
import { pathToFileURL } from "node:url";
import { awsErrorCode, currentContainer, imageRef, imageTagFor, isDigest, isImageRef, manifestKind, scanBlocks, scanCounts, serviceIsActive, serviceOrigin, withImage } from "./deploy-lib.mjs";

/**
 * @param {string[]} argv
 * @param {string} stdin
 * @returns {{ code: 0 | 1 | 2, out?: string }}
 */
export function run(argv, stdin = "") {
  const [command, ...args] = argv;
  const json = () => JSON.parse(stdin);
  try {
    switch (command) {
      case "tag":
        return { code: 0, out: imageTagFor(args[0]) };
      case "digest-ok":
        return isDigest(args[0]) ? { code: 0, out: args[0] } : { code: 1 };
      case "image-ref":
        return { code: 0, out: imageRef({ registry: args[0], repository: args[1], digest: args[2] }) };
      case "scan-counts": {
        const counts = scanCounts(json());
        const out = `critical=${counts.critical} high=${counts.high} medium=${counts.medium} low=${counts.low} other=${counts.other}`;
        return scanBlocks(counts) ? { code: 1, out } : { code: 0, out };
      }
      case "current-image": {
        // Only a digest-pinned ECR reference is usable as "the previous image" for a rollback.
        const image = currentContainer(json()).image;
        return isImageRef(image) ? { code: 0, out: image } : { code: 1 };
      }
      case "container":
        return { code: 0, out: JSON.stringify(withImage(currentContainer(json()), args[0])) };
      case "origin":
        return { code: 0, out: serviceOrigin(json()) };
      case "manifest-kind":
        return { code: 0, out: manifestKind(stdin) };
      case "aws-error-code":
        return { code: 0, out: awsErrorCode(stdin) };
      case "active":
        return serviceIsActive(json()) ? { code: 0 } : { code: 1 };
      default:
        return { code: 2 };
    }
  } catch {
    // The reason is not printed: the input may be an AWS answer. A refused call prints nothing and exits 1.
    return { code: 1 };
  }
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { code, out } = run(process.argv.slice(2), await readStdin());
  if (out !== undefined) process.stdout.write(`${out}\n`);
  process.exit(code);
}

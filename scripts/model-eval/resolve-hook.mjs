import { existsSync, statSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TS_TRIES = [".ts", "/index.ts"];

function tryTs(base) {
  if (existsSync(base) && statSync(base).isFile()) return base;
  for (const suffix of TS_TRIES) {
    const candidate = base + suffix;
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Node resolve hook: "@/x" is the repo root, and a relative import with no extension may be a .ts file. */
export async function resolve(specifier, context, nextResolve) {
  // The entry file itself arrives as an absolute file URL: say it is TypeScript so Node does not guess.
  if (specifier.startsWith("file:") && specifier.endsWith(".ts")) return { url: specifier, shortCircuit: true, format: "module-typescript" };
  let base = null;
  if (specifier.startsWith("@/")) base = path.join(ROOT, specifier.slice(2));
  else if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:") && !path.extname(specifier)) {
    base = path.resolve(path.dirname(fileURLToPath(context.parentURL)), specifier);
  }
  if (base !== null) {
    const found = tryTs(base);
    if (found !== null) return { url: pathToFileURL(found).href, shortCircuit: true, format: "module-typescript" };
  }
  return nextResolve(specifier, context);
}

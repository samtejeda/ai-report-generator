import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { createBedrockClient, SdkMissingError } from "./bedrock";
import { loadBannedTerms } from "./checks";
import { EvalConfigError, loadCases, loadMethodology, loadModels, PASS_NAMES } from "./config";
import { estimateModel } from "./estimate";
import { buildResultsFile, renderTable } from "./report";
import { runEval, type ConverseClient } from "./runner";

const HERE = import.meta.dirname;
const REPO_ROOT = path.resolve(HERE, "..", "..");

const USAGE = `Offline model comparison on synthetic cases, through Amazon Bedrock (Converse API).

Dry run is the default: it prints models, cases, passes, a token and cost estimate, and makes no network call.

  npm run model:eval -- --cases <dir> --methodology <file> [options]

  --cases <dir>          directory of synthetic case .json files (required)
  --methodology <file>   local methodology JSON, read at run time, never copied or logged (required)
  --models <file>        model list (default scripts/model-eval/models.json)
  --only <a,b>           only these model labels
  --budget <usd>         hard stop on the total cost estimate (default 5)
  --timeout-ms <n>       per-call timeout (default 60000)
  --region <r>           overrides the region in the models file
  --profile <name>       AWS named profile for the standard credential chain
  --out <dir>            results directory (default eval-results, gitignored)
  --run                  make real Bedrock calls (default is a dry run)
`;

export type CliIo = {
  out(line: string): void;
  err(line: string): void;
  /** Builds the real client. Tests replace it with a fake; the default loads the AWS SDK. */
  createClient?: (options: { region: string; profile?: string }) => Promise<ConverseClient>;
  now?: () => Date;
};

/** A profile is a name. Anything that looks like a key is refused so a secret pasted here is never used or echoed. */
function validProfile(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value) && !/^(AKIA|ASIA|AIDA)/.test(value);
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        cases: { type: "string" },
        methodology: { type: "string" },
        models: { type: "string" },
        only: { type: "string" },
        budget: { type: "string" },
        "timeout-ms": { type: "string" },
        region: { type: "string" },
        profile: { type: "string" },
        out: { type: "string" },
        run: { type: "boolean" },
        help: { type: "boolean" },
      },
    }));
  } catch {
    io.err("Unknown or malformed option.\n" + USAGE);
    return 3;
  }
  if (values.help) {
    io.out(USAGE);
    return 0;
  }
  if (!values.cases || !values.methodology) {
    io.err("--cases and --methodology are required.\n" + USAGE);
    return 3;
  }
  const budget = values.budget === undefined ? 5 : Number(values.budget);
  const timeoutMs = values["timeout-ms"] === undefined ? 60_000 : Number(values["timeout-ms"]);
  if (!Number.isFinite(budget) || budget <= 0 || budget > 1000) {
    io.err("--budget must be a number of US dollars above 0 and at most 1000.");
    return 3;
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600_000) {
    io.err("--timeout-ms must be a whole number between 1000 and 600000.");
    return 3;
  }
  if (values.profile !== undefined && !validProfile(values.profile)) {
    io.err("--profile must be the name of an AWS profile. Keys are never accepted here.");
    return 3;
  }

  try {
    const modelsFile = loadModels(values.models ?? path.join(HERE, "models.json"));
    const only = values.only === undefined ? null : new Set(values.only.split(",").map((s) => s.trim()));
    const models = modelsFile.models.filter((m) => only === null || only.has(m.label));
    if (models.length === 0) {
      io.err("No model matches --only.");
      return 3;
    }
    const cases = loadCases(values.cases);
    const { methodology, sha256 } = loadMethodology(values.methodology);
    const bannedTerms = loadBannedTerms(path.join(HERE, "banned-terms.json"));
    const region = values.region ?? modelsFile.region;
    if (!path.relative(REPO_ROOT, path.resolve(values.methodology)).startsWith("..")) {
      io.err("Warning: the methodology file is inside the repository. Keep it outside, or in a gitignored place: it is never to be committed.");
    }

    // ---- dry run (the default): numbers only, no network
    if (!values.run) {
      io.out(`DRY RUN: no network call is made. Add --run for a real run.`);
      io.out(`Region ${region}. Cases: ${cases.map((c) => `${c.id} (${c.seededGaps.length} seeded gaps)`).join(", ")}.`);
      io.out(`Passes per model and case: ${PASS_NAMES.join(", ")}, one call at a time, no retry.`);
      let total = 0;
      let totalKnown = true;
      for (const model of models) {
        const e = estimateModel(model, cases, methodology);
        const flags = [model.bedrockModelId === null ? "no model id (would be reported as not available)" : null, e.costUsd === null ? "no price (would be skipped on a real run)" : null].filter(Boolean);
        io.out(
          `  ${model.label}: ${e.calls} calls, up to ~${e.inputTokens} tokens in, up to ~${e.outputTokens} out, ` +
            `${e.costUsd === null ? "cost unknown" : `up to ~$${e.costUsd.toFixed(4)}`}${flags.length ? ` [${flags.join("; ")}]` : ""}`,
        );
        if (e.costUsd === null) totalKnown = false;
        else total += e.costUsd;
      }
      io.out(`Estimated total (upper bound, ~4 characters per token): ${totalKnown ? `~$${total.toFixed(4)}` : `at least ~$${total.toFixed(4)}, some prices unknown`}. Budget: $${budget.toFixed(2)}.`);
      if (totalKnown && total > budget) io.out("Note: the upper bound is above the budget; a real run would stop at the budget.");
      return 0;
    }

    // ---- real run
    io.out(`REAL RUN in ${region}${values.profile ? ` with profile ${values.profile}` : ""}. Synthetic cases only. Budget $${budget.toFixed(2)}.`);
    const client = await (io.createClient ?? createBedrockClient)({ region, ...(values.profile ? { profile: values.profile } : {}) });
    const result = await runEval({
      client,
      models,
      cases,
      methodology,
      methodologySha256: sha256,
      region,
      budgetUsd: budget,
      timeoutMs,
      bannedTerms,
      log: (line) => io.out(line),
      ...(io.now ? { now: io.now } : {}),
    });
    const file = buildResultsFile(result);
    io.out("");
    io.out(renderTable(file.summary));
    io.out(`\nSpent (estimate from reported tokens): $${result.spentUsd.toFixed(4)} of $${budget.toFixed(2)}.${result.budgetStopped ? " STOPPED: the budget was reached." : ""}`);

    const outDir = path.resolve(values.out ?? "eval-results");
    mkdirSync(outDir, { recursive: true });
    const stamp = result.startedAt.replace(/[:.]/g, "-");
    const target = path.join(outDir, `eval-${stamp}.json`);
    writeFileSync(target, JSON.stringify(file, null, 2) + "\n", { flag: "wx" });
    io.out(`Results: ${target}`);
    return 0;
  } catch (error) {
    if (error instanceof EvalConfigError) {
      io.err(error.message);
      return 1;
    }
    if (error instanceof SdkMissingError) {
      io.err(error.message);
      return 2;
    }
    io.err("The eval failed with an unexpected error. No details are printed on purpose: they could echo input.");
    return 1;
  }
}

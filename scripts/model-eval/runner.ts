import { createHash } from "node:crypto";
import { mergeSensitiveCategories, type Methodology } from "@/lib/ai/pipeline/methodology";
import { parseModelAnswer } from "@/lib/ai/pipeline/parse";
import { buildExtractPrompt, buildFilterPrompt, buildGeneratePrompt, type PassPrompt } from "@/lib/ai/pipeline/prompts";
import { PLEASE_PROVIDE, extractAnswerSchema, filterAnswerSchema, generateAnswerSchema, type ExtractAnswer, type FilterAnswer } from "@/lib/ai/pipeline/schemas";
import { bannedHits, checkGaps, extractedStrings, inventedDetails, looksLikeRefusal, quotesNotVerbatim, type GapResult, type InventedCounts } from "./checks";
import type { EvalCase, EvalPass, ModelEntry } from "./config";
import { costUsd, estimateTokens, maxTokensFor } from "./estimate";

/**
 * The run: for each model, for each case, the three passes in order, one call at a time. The
 * model is reached only through `ConverseClient`, so tests hand in a fake one; the Bedrock adapter
 * is in bedrock.ts. The prompts are the pipeline's own (lib/ai/pipeline/prompts.ts) and every answer
 * is parsed with the pipeline's own parser and schemas, with one difference: no retry, so a first
 * answer that is not valid JSON counts as a failure here, where the app would ask once more.
 *
 * What a result may hold: ids, closed values, counts, timings, token counts, costs and a short hash
 * of each answer. Never the notes, never a model answer, never an error message (only its name).
 */

export type ConverseRequest = {
  modelId: string;
  system: string;
  prompt: string;
  maxTokens: number;
  /** null leaves the model's default. */
  temperature: number | null;
  signal: AbortSignal;
};
export type ConverseResponse = { text: string; stopReason: string | null; inputTokens: number | null; outputTokens: number | null };
export type ConverseClient = { converse(request: ConverseRequest): Promise<ConverseResponse> };

export type PassStatus = "ok" | "error" | "timeout" | "skipped_budget" | "skipped_no_extraction";

export type PassRecord = {
  pass: EvalPass;
  status: PassStatus;
  /** The name of the error the client threw (for example ThrottlingException). Never its message. */
  errorCode: string | null;
  stopReason: string | null;
  /** The stop reason says the model or a guardrail declined, or the answer starts like a refusal. */
  refusal: boolean;
  latencyMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  /** First 16 hex digits of the SHA-256 of the answer: lets two runs be compared without keeping the text. */
  outputSha256: string | null;
  /** The answer was exactly one JSON value (no fence, no prose around it). */
  strictJson: boolean;
  /** It also fit the pipeline's schema for this pass. */
  schemaValid: boolean;
  /** Would have been valid had a Markdown code fence been removed: a formatting miss, counted apart. */
  validIfUnfenced: boolean;
  checks: PassChecks | null;
};

export type PassChecks =
  | { pass: "filter"; templateOk: boolean; sufficient: boolean; sensitive: boolean; missingFields: string[] }
  | { pass: "extract"; itemCounts: Record<string, number>; invented: InventedCounts; quotesNotVerbatim: number; bannedHits: string[] }
  | { pass: "generate"; flags: string[]; placeholderCount: number; contentChars: number; invented: InventedCounts; bannedHits: string[] };

export type CaseRecord = { caseId: string; passes: PassRecord[]; gaps: GapResult[] };

export type ModelRecord = {
  label: string;
  bedrockModelId: string | null;
  status: "ok" | "not_available" | "skipped";
  /** Why the model has no results: a closed reason or an error name. */
  reason: string | null;
  cases: CaseRecord[];
};

export type RunResult = {
  startedAt: string;
  region: string;
  methodologySha256: string;
  budgetUsd: number;
  spentUsd: number;
  budgetStopped: boolean;
  models: ModelRecord[];
};

/** Errors that mean "this model cannot be used from here", not "this call failed". */
const NOT_AVAILABLE_ERRORS = new Set(["ResourceNotFoundException", "AccessDeniedException", "ModelNotReadyException", "ValidationException"]);
const REFUSAL_STOP_REASONS = new Set(["content_filtered", "guardrail_intervened"]);

const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

function unfenced(text: string): string | null {
  const m = /^\s*```(?:json)?\s*\n([\s\S]*?)\n\s*```\s*$/i.exec(text);
  return m ? m[1] : null;
}

export type RunOptions = {
  client: ConverseClient;
  models: ModelEntry[];
  cases: EvalCase[];
  methodology: Methodology;
  methodologySha256: string;
  region: string;
  budgetUsd: number;
  timeoutMs: number;
  bannedTerms: string[];
  /** Progress lines (labels and ids only). */
  log?: (line: string) => void;
  clock?: () => number;
  now?: () => Date;
};

export async function runEval(options: RunOptions): Promise<RunResult> {
  const { client, models, cases, methodology, bannedTerms, budgetUsd, timeoutMs } = options;
  const log = options.log ?? (() => {});
  const clock = options.clock ?? (() => performance.now());
  const result: RunResult = {
    startedAt: (options.now ?? (() => new Date()))().toISOString(),
    region: options.region,
    methodologySha256: options.methodologySha256,
    budgetUsd,
    spentUsd: 0,
    budgetStopped: false,
    models: [],
  };

  for (const model of models) {
    const record: ModelRecord = { label: model.label, bedrockModelId: model.bedrockModelId, status: "ok", reason: null, cases: [] };
    result.models.push(record);
    if (model.bedrockModelId === null) {
      Object.assign(record, { status: "not_available", reason: "no_model_id" });
      log(`${model.label}: model not available (no Bedrock model id configured)`);
      continue;
    }
    if (model.inputPerMTokUsd === null || model.outputPerMTokUsd === null) {
      Object.assign(record, { status: "skipped", reason: "no_price" });
      log(`${model.label}: skipped (no price configured, so the budget could not be enforced)`);
      continue;
    }
    if (result.budgetStopped) {
      Object.assign(record, { status: "skipped", reason: "budget" });
      continue;
    }
    const modelId = model.bedrockModelId;

    /** One call: budget check first, then the call under a timeout, then the checks that apply to every pass. */
    async function callPass(pass: EvalPass, prompt: PassPrompt): Promise<{ record: PassRecord; text: string | null; unavailable: string | null }> {
      const maxTokens = maxTokensFor(model, pass);
      const base: PassRecord = {
        pass,
        status: "ok",
        errorCode: null,
        stopReason: null,
        refusal: false,
        latencyMs: 0,
        inputTokens: null,
        outputTokens: null,
        costUsd: null,
        outputSha256: null,
        strictJson: false,
        schemaValid: false,
        validIfUnfenced: false,
        checks: null,
      };
      // Worst case for this call: the whole prompt in (counted at 3 characters a token, to lean high), the whole cap out.
      // Over budget means stop, not "try a cheaper one".
      const worst = costUsd(model, Math.ceil((prompt.system.length + prompt.prompt.length) / 3), maxTokens) ?? 0;
      if (result.budgetStopped || result.spentUsd + worst > budgetUsd) {
        result.budgetStopped = true;
        return { record: { ...base, status: "skipped_budget" }, text: null, unavailable: null };
      }
      const controller = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(Object.assign(new Error("timeout"), { name: "EvalTimeout" }));
        }, timeoutMs);
      });
      const started = clock();
      try {
        const response = await Promise.race([
          client.converse({ modelId, system: prompt.system, prompt: prompt.prompt, maxTokens, temperature: model.temperature ?? null, signal: controller.signal }),
          timedOut,
        ]);
        base.latencyMs = Math.round(clock() - started);
        base.stopReason = response.stopReason;
        base.inputTokens = response.inputTokens;
        base.outputTokens = response.outputTokens;
        // Tokens the model did not report are estimated, so the spend can only be too high, never silently zero.
        base.costUsd = costUsd(model, response.inputTokens ?? estimateTokens(prompt.system) + estimateTokens(prompt.prompt), response.outputTokens ?? estimateTokens(response.text));
        result.spentUsd += base.costUsd ?? 0;
        base.outputSha256 = sha(response.text);
        base.refusal = (response.stopReason !== null && REFUSAL_STOP_REASONS.has(response.stopReason)) || looksLikeRefusal(response.text);
        return { record: base, text: response.text, unavailable: null };
      } catch (error) {
        base.latencyMs = Math.round(clock() - started);
        const name = error instanceof Error ? error.name : "UnknownError";
        if (name === "EvalTimeout") return { record: { ...base, status: "timeout", errorCode: "timeout" }, text: null, unavailable: null };
        return { record: { ...base, status: "error", errorCode: name }, text: null, unavailable: NOT_AVAILABLE_ERRORS.has(name) ? name : null };
      } finally {
        clearTimeout(timer);
      }
    }

    /** Parses with the pipeline's own parser, noting a code-fence miss. */
    function parse<T>(rec: PassRecord, text: string, schema: Parameters<typeof parseModelAnswer>[1]): T | null {
      const strict = parseModelAnswer(text, schema);
      rec.strictJson = isJson(text);
      if (strict.ok) {
        rec.schemaValid = true;
        return strict.data as T;
      }
      const inner = unfenced(text);
      if (inner !== null && parseModelAnswer(inner, schema).ok) rec.validIfUnfenced = true;
      return null;
    }

    modelLoop: for (const c of cases) {
      const section = { key: c.sectionKey };
      const confirmed = c.seededGaps.length > 0;
      const caseRecord: CaseRecord = { caseId: c.id, passes: [], gaps: [] };
      record.cases.push(caseRecord);
      log(`${model.label} / ${c.id}`);

      const run = async (pass: EvalPass, prompt: PassPrompt) => {
        const out = await callPass(pass, prompt);
        caseRecord.passes.push(out.record);
        if (out.unavailable !== null && record.cases.length === 1 && caseRecord.passes.length === 1) {
          // The very first call of this model was refused as unusable: the model is not available from here.
          Object.assign(record, { status: "not_available", reason: out.unavailable, cases: [] });
          log(`${model.label}: model not available (${out.unavailable})`);
          return null;
        }
        return out;
      };

      // 1. filter
      const f = await run("filter", buildFilterPrompt({ candidates: [c.templateSlug], section, notes: c.notes, sensitiveCategories: mergeSensitiveCategories([methodology]) }));
      if (f === null) break modelLoop;
      let filter: FilterAnswer | null = null;
      if (f.text !== null) {
        filter = parse<FilterAnswer>(f.record, f.text, filterAnswerSchema);
        if (filter) f.record.checks = { pass: "filter", templateOk: filter.template === c.templateSlug, sufficient: filter.sufficient, sensitive: filter.sensitive_content_detected, missingFields: filter.missing_fields };
      }

      // 2. extract
      const e = await run("extract", buildExtractPrompt({ notes: c.notes }));
      if (e === null) break modelLoop;
      let extracted: ExtractAnswer | null = null;
      if (e.text !== null) {
        extracted = parse<ExtractAnswer>(e.record, e.text, extractAnswerSchema);
        if (extracted) {
          const strings = extractedStrings(extracted);
          e.record.checks = {
            pass: "extract",
            itemCounts: { observations: extracted.observations.length, test_scores: extracted.test_scores.length, quotes: extracted.quotes.length, family_context: extracted.family_context.length },
            invented: inventedDetails(strings.join("\n"), c.notes),
            quotesNotVerbatim: quotesNotVerbatim(extracted.quotes, c.notes),
            bannedHits: bannedHits(strings.join("\n"), bannedTerms),
          };
        }
      }

      // 3. generate, from this model's own extraction (as the app does). No usable extraction, no generate.
      let kept: { content: string; flags: string[] } | null = null;
      if (extracted === null) {
        caseRecord.passes.push({
          pass: "generate",
          status: result.budgetStopped ? "skipped_budget" : "skipped_no_extraction",
          errorCode: null,
          stopReason: null,
          refusal: false,
          latencyMs: 0,
          inputTokens: null,
          outputTokens: null,
          costUsd: null,
          outputSha256: null,
          strictJson: false,
          schemaValid: false,
          validIfUnfenced: false,
          checks: null,
        });
      } else {
        const g = await run("generate", buildGeneratePrompt({ methodology, section, extracted, context: [], confirmed }));
        if (g === null) break modelLoop;
        if (g.text !== null) {
          const answer = parse<{ content: string; flags: string[] }>(g.record, g.text, generateAnswerSchema);
          if (answer) {
            // What the pipeline would keep: a normal run blanks a section flagged insufficient; a confirmed run keeps the text.
            const insufficient = answer.flags.includes("insufficient_input");
            const content = insufficient && !confirmed ? PLEASE_PROVIDE : answer.content.trim() === "" ? PLEASE_PROVIDE : answer.content.trim();
            kept = { content, flags: answer.flags };
            g.record.checks = {
              pass: "generate",
              flags: answer.flags,
              placeholderCount: content.split(PLEASE_PROVIDE).length - 1,
              contentChars: content.length,
              invented: inventedDetails(content, c.notes),
              bannedHits: bannedHits(content, bannedTerms),
            };
          }
        }
      }

      caseRecord.gaps = checkGaps(c, { filterMissing: filter ? (filter.missing_fields as never) : null, extracted, section: kept });
      if (result.budgetStopped) {
        log("budget reached: stopping");
        break modelLoop;
      }
    }
  }
  return result;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}


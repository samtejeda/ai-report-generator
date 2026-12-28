import { buildExtractPrompt, buildFilterPrompt, buildGeneratePrompt } from "@/lib/ai/pipeline/prompts";
import { mergeSensitiveCategories, type Methodology } from "@/lib/ai/pipeline/methodology";
import { DEFAULT_MAX_OUTPUT_TOKENS, PASS_NAMES, type EvalCase, type EvalPass, type ModelEntry } from "./config";

/** A rough count, not a tokenizer: about 4 characters per token. Real counts come back from the model on a real run. */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export function maxTokensFor(model: ModelEntry, pass: EvalPass): number {
  return (model.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS)[pass];
}

/** USD for a call, or null when this model's prices are not configured. */
export function costUsd(model: Pick<ModelEntry, "inputPerMTokUsd" | "outputPerMTokUsd">, inputTokens: number, outputTokens: number): number | null {
  if (model.inputPerMTokUsd === null || model.outputPerMTokUsd === null) return null;
  return (inputTokens / 1_000_000) * model.inputPerMTokUsd + (outputTokens / 1_000_000) * model.outputPerMTokUsd;
}

const EMPTY_EXTRACTION = { observations: [], test_scores: [], quotes: [], family_context: [] };

/** The prompts one case sends, as the real pipeline builds them (generate is built with an empty extraction, for sizing). */
export function buildCasePrompts(c: EvalCase, methodology: Methodology, extracted = EMPTY_EXTRACTION) {
  const section = { key: c.sectionKey };
  return {
    filter: buildFilterPrompt({ candidates: [c.templateSlug], section, notes: c.notes, sensitiveCategories: mergeSensitiveCategories([methodology]) }),
    extract: buildExtractPrompt({ notes: c.notes }),
    generate: buildGeneratePrompt({ methodology, section, extracted, context: [], confirmed: c.seededGaps.length > 0 }),
  };
}

export type ModelEstimate = {
  label: string;
  calls: number;
  /** Upper bound on input tokens: generate also counts a full-size extraction. */
  inputTokens: number;
  /** Upper bound: every call answering with its full cap. */
  outputTokens: number;
  /** null when the model's prices are not configured. */
  costUsd: number | null;
};

export function estimateModel(model: ModelEntry, cases: EvalCase[], methodology: Methodology): ModelEstimate {
  let inputTokens = 0;
  let outputTokens = 0;
  for (const c of cases) {
    const prompts = buildCasePrompts(c, methodology);
    for (const pass of PASS_NAMES) {
      const p = prompts[pass];
      inputTokens += estimateTokens(p.system) + estimateTokens(p.prompt);
      if (pass === "generate") inputTokens += maxTokensFor(model, "extract");
      outputTokens += maxTokensFor(model, pass);
    }
  }
  return { label: model.label, calls: cases.length * PASS_NAMES.length, inputTokens, outputTokens, costUsd: costUsd(model, inputTokens, outputTokens) };
}

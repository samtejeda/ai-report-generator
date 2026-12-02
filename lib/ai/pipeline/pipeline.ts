import { z } from "zod";
import { PipelineError } from "../errors";
import { boundContext, noContext, type ContextProvider } from "./context";
import { mergeSensitiveCategories, type LoadedMethodology } from "./methodology";
import { createBudget, runPass, type ModelCall, type PassMetadata } from "./passes";
import { buildExtractPrompt, buildFilterPrompt, buildGeneratePrompt } from "./prompts";
import {
  EXTRACT_FIELDS,
  PLEASE_PROVIDE,
  extractAnswerSchema,
  filterAnswerSchema,
  generateAnswerSchema,
  isUsableSectionText,
  orderFlags,
  type ExtractAnswer,
  type ExtractField,
  type SectionFlag,
  type SectionResult,
} from "./schemas";

/**
 * The three passes in order for ONE section: filter (which template, is there enough, anything
 * sensitive), extract (structured fields from the notes), generate (the section, from the
 * methodology plus the extracted fields plus per-request context). Each pass is its own narrow
 * prompt and its own model role; none does another's job.
 *
 * The methodology is loaded FIRST, before any model is asked anything, so an unusable one (none, a
 * placeholder, content that does not parse) fails before a single model call. Its optional
 * `sensitive_categories` list goes to the filter pass and nowhere else.
 *
 * Not enough input is a normal result, not an error: the section comes back as `[Please provide]`
 * with an `insufficient_input` flag, and the later passes do not run. The one exception is
 * `proceedIfInsufficient` (the person accepted thin notes): then the run goes on and writes what the
 * notes support, with `[Please provide]` in place where they do not.
 *
 * Everything outside the model is injected (`PipelineDeps`), so the whole thing runs in tests on
 * scripted answers. The real wiring, with the database and the endpoint, is `runPipeline` in
 * lib/ai/inference.ts: this file reaches no network, no database and no logger.
 */

/** Per call and for the whole run. The route's own limit is 60 s (lib/reports/generation-limits.ts). */
export const PIPELINE_CALL_TIMEOUT_MS = 30_000;
export const PIPELINE_BUDGET_MS = 50_000;
/** Long notes degrade a small model; longer input is refused until chunked extraction exists. */
export const MAX_NOTES_CHARS = 20_000;

export const pipelineInputSchema = z.strictObject({
  /** The templates the caller's practice offers for this input (today: the report's own). Filter picks one. */
  templates: z
    .array(z.strictObject({ id: z.uuid(), slug: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/) }))
    .min(1)
    .max(10)
    .refine((t) => new Set(t.map((x) => x.slug)).size === t.length),
  /** Which section to write. A closed pattern, so it can go into a prompt as is. */
  sectionKey: z.string().regex(/^[a-z0-9_]{1,64}$/),
  notes: z.string().max(MAX_NOTES_CHARS),
});
export type PipelineInput = z.input<typeof pipelineInputSchema>;

export type PipelineDeps = {
  callModel: ModelCall;
  /** Loads the methodology for a template, within the caller's practice. Throws PipelineError("methodology_unavailable"). */
  loadMethodology: (templateId: string) => Promise<LoadedMethodology>;
  /** RAG SEAM (see context.ts). Defaults to retrieving nothing. */
  retrieveContext?: ContextProvider;
  /**
   * Called once, after the filter has said go and before extract: the caller's point of no return
   * (the route claims the report here). It is awaited, and whatever it throws propagates exactly as
   * thrown: it is not wrapped, so a refusal by the caller never turns into `internal`. Not called
   * when the filter stops the run, when a pass fails first, or for empty notes.
   */
  onProceed?: () => Promise<void>;
  now?: () => number;
};

export type PipelineOptions = {
  budgetMs?: number;
  callTimeoutMs?: number;
  /**
   * The person has accepted thin notes: a filter result of `sufficient: false` no longer stops the
   * run. The run goes on (hook, extract, generate) and generate uses the confirmed rule in every
   * such run, even when the filter says sufficient this time. The model's text is kept (a blank
   * answer becomes `[Please provide]`), `insufficient_input` is added when the filter said thin
   * (and stays if the model set it itself), and the outcome is `generated`.
   */
  proceedIfInsufficient?: boolean;
  /**
   * A stored extraction for these exact notes (the caller's cache; see extractionCacheKey in
   * inference.ts). Untrusted until it parses with extractAnswerSchema: a valid one replaces the
   * extract pass entirely (no model call, no `extract` entry in `passes`); anything else counts as a
   * miss and the pass runs. The filter, `onProceed` and generate steps run as usual either way.
   */
  cachedExtraction?: unknown;
  /**
   * Awaited once, after a FRESH extract pass has been checked against extractAnswerSchema and never
   * on a cache hit: where the caller stores the extraction. It gets its own copy of the validated
   * value. Whatever it throws is swallowed (reported only as `extractCacheWriteFailed`), so a cache
   * write can never fail a generation.
   */
  onExtracted?: (extracted: ExtractAnswer) => Promise<void>;
};

export type PipelineResult = {
  outcome: "generated" | "insufficient_input";
  section: SectionResult & { key: string };
  /** Which of the offered templates filter chose; null when nothing was classified (empty notes). */
  template: { id: string; slug: string } | null;
  /** The prompt version used, to record with the generation; null when no methodology was needed. */
  methodologyPromptId: string | null;
  /** Field categories the notes did not cover, when filter said so. A closed list, no model text. */
  missingFields: ExtractField[];
  /** One entry per pass that ran: model, tokens, latency, attempts. No client text. */
  passes: PassMetadata[];
  /** True only when a valid `cachedExtraction` replaced the extract pass. */
  extractCached: boolean;
  /** True when `onExtracted` threw. A flag only: the error itself is dropped because it may carry content, and lib/ai never logs. */
  extractCacheWriteFailed: boolean;
};

export async function runSectionPipeline(
  deps: PipelineDeps,
  ctx: { organizationId: string },
  rawInput: PipelineInput,
  options: PipelineOptions = {},
): Promise<PipelineResult> {
  const parsedInput = pipelineInputSchema.safeParse(rawInput);
  if (!parsedInput.success) throw new PipelineError("invalid_input");
  const { templates, sectionKey, notes } = parsedInput.data;
  const section = { key: sectionKey };

  // Nothing written: no model is asked to work from nothing.
  if (notes.trim() === "") {
    return {
      outcome: "insufficient_input",
      section: { key: sectionKey, content: PLEASE_PROVIDE, flags: ["insufficient_input"] },
      template: null,
      methodologyPromptId: null,
      missingFields: [...EXTRACT_FIELDS],
      passes: [],
      extractCached: false,
      extractCacheWriteFailed: false,
    };
  }

  const budget = createBudget(options.budgetMs ?? PIPELINE_BUDGET_MS, deps.now);
  const callTimeoutMs = options.callTimeoutMs ?? PIPELINE_CALL_TIMEOUT_MS;
  const passes: PassMetadata[] = [];

  // 0. The practice's methodology for every candidate template (a report has one), through the
  // tenant data layer, before any model call.
  const loadedByTemplate = new Map<string, LoadedMethodology>();
  for (const t of templates) {
    try {
      loadedByTemplate.set(t.id, await deps.loadMethodology(t.id));
    } catch (error) {
      throw error instanceof PipelineError ? error : new PipelineError("internal");
    }
  }

  // 1. filter
  const candidates = templates.map((t) => t.slug);
  const filtered = await runPass({
    pass: "filter",
    schema: filterAnswerSchema,
    prompt: buildFilterPrompt({ candidates, section, notes, sensitiveCategories: mergeSensitiveCategories([...loadedByTemplate.values()].map((l) => l.methodology)) }),
    check: (a) => candidates.includes(a.template),
    callModel: deps.callModel,
    callTimeoutMs,
    budget,
  });
  passes.push(filtered.meta);
  const template = templates.find((t) => t.slug === filtered.data.template);
  const loaded = template ? loadedByTemplate.get(template.id) : undefined;
  if (!template || !loaded) throw new PipelineError("internal", "filter");
  const sensitive = filtered.data.sensitive_content_detected;

  const thin = !filtered.data.sufficient;
  const confirmed = options.proceedIfInsufficient === true;

  if (thin && !confirmed) {
    return {
      outcome: "insufficient_input",
      section: { key: sectionKey, content: PLEASE_PROVIDE, flags: orderFlags(["insufficient_input", ...(sensitive ? (["sensitive_content_detected"] as const) : [])]) },
      template,
      methodologyPromptId: null,
      missingFields: filtered.data.missing_fields,
      passes,
      extractCached: false,
      extractCacheWriteFailed: false,
    };
  }

  // The filter said go (or the person confirmed): the caller's hook runs now, before any more model work. Its failure is not ours to reword.
  await deps.onProceed?.();

  // 2. extract, unless the caller holds a valid stored extraction for these notes (an invalid one is a miss).
  const cachedParse = options.cachedExtraction === undefined ? undefined : extractAnswerSchema.safeParse(options.cachedExtraction);
  const extractCached = cachedParse?.success === true;
  let extractedData: ExtractAnswer;
  let extractCacheWriteFailed = false;
  if (cachedParse?.success) {
    extractedData = cachedParse.data;
  } else {
    const extracted = await runPass({
      pass: "extract",
      schema: extractAnswerSchema,
      prompt: buildExtractPrompt({ notes }),
      callModel: deps.callModel,
      callTimeoutMs,
      budget,
    });
    passes.push(extracted.meta);
    extractedData = extracted.data;
    if (options.onExtracted) {
      try {
        // After validation only, and with a copy, so the hook cannot change what generate sees.
        await options.onExtracted(structuredClone(extractedData));
      } catch {
        extractCacheWriteFailed = true;
      }
    }
  }

  // RAG SEAM: per-request context. Empty today.
  let context;
  try {
    context = boundContext(await (deps.retrieveContext ?? noContext)({ organizationId: ctx.organizationId, sectionKey, extracted: extractedData }));
  } catch {
    throw new PipelineError("internal", "generate");
  }

  // 3. generate
  const generated = await runPass({
    pass: "generate",
    schema: generateAnswerSchema,
    prompt: buildGeneratePrompt({ methodology: loaded.methodology, section, extracted: extractedData, context, confirmed }),
    // Text we are going to keep must pass the same rules as text a person may save (a normal run drops it instead).
    check: confirmed ? (a) => a.content.trim() === "" || isUsableSectionText(a.content) : undefined,
    callModel: deps.callModel,
    callTimeoutMs,
    budget,
  });
  passes.push(generated.meta);

  const flags = new Set<SectionFlag>(generated.data.flags);
  if (sensitive) flags.add("sensitive_content_detected");

  if (confirmed) {
    // The person accepted thin notes: keep what was written. The flag is forced only when the filter
    // said thin; if the model set it itself it stays. Blank text (only possible with that flag) is
    // never stored as blank.
    if (thin) flags.add("insufficient_input");
    const text = generated.data.content.trim();
    return {
      outcome: "generated",
      section: { key: sectionKey, content: text === "" ? PLEASE_PROVIDE : text, flags: orderFlags(flags) },
      template,
      methodologyPromptId: loaded.promptId,
      missingFields: thin ? filtered.data.missing_fields : [],
      passes,
      extractCached,
      extractCacheWriteFailed,
    };
  }

  const insufficient = flags.has("insufficient_input");
  return {
    outcome: insufficient ? "insufficient_input" : "generated",
    // Flags, not text: whatever the model wrote for an under-supported section is dropped.
    section: { key: sectionKey, content: insufficient ? PLEASE_PROVIDE : generated.data.content.trim(), flags: orderFlags(flags) },
    template,
    methodologyPromptId: loaded.promptId,
    missingFields: [],
    passes,
    extractCached,
    extractCacheWriteFailed,
  };
}

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { MAX_NOTES_CHARS } from "@/lib/ai/pipeline/pipeline";
import { parseMethodologyContent, type Methodology } from "@/lib/ai/pipeline/methodology";
import { EXTRACT_FIELDS } from "@/lib/ai/pipeline/schemas";

/**
 * Everything the eval reads from disk. Errors here are fixed sentences that name a file and a path
 * inside it, never a value from it: a case holds notes and the methodology file is the practice's
 * IP, and neither may travel into a message.
 */

export const PASS_NAMES = ["filter", "extract", "generate"] as const;
export type EvalPass = (typeof PASS_NAMES)[number];

/** The per-pass answer caps of the real pipeline (lib/ai/pipeline/passes.ts PASS_MAX_OUTPUT_TOKENS). */
export const DEFAULT_MAX_OUTPUT_TOKENS: Record<EvalPass, number> = { filter: 256, extract: 2048, generate: 2048 };

const price = z.number().nonnegative().max(10_000).nullable();
const caps = z.strictObject({ filter: z.number().int().min(16).max(32_000), extract: z.number().int().min(16).max(32_000), generate: z.number().int().min(16).max(32_000) });

const modelEntry = z.object({
  /** Our own short name for the row in the results table. */
  label: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  /** Bedrock model id or inference profile id. null means "not configured": reported as not available, never guessed. */
  bedrockModelId: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,255}$/)
    .nullable(),
  /** USD per million tokens. null means unknown: the model is skipped on a real run, because the budget cannot be enforced without it. */
  inputPerMTokUsd: price,
  outputPerMTokUsd: price,
  /** Optional per-model override of the answer caps (a model that thinks before it answers may need more room). */
  maxOutputTokens: caps.optional(),
  /** Optional; null or absent leaves the model's own default. */
  temperature: z.number().min(0).max(2).nullable().optional(),
});
export type ModelEntry = z.infer<typeof modelEntry>;

export const modelsFileSchema = z.object({
  region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/).default("us-east-2"),
  models: z
    .array(modelEntry)
    .min(1)
    .max(20)
    .refine((m) => new Set(m.map((x) => x.label)).size === m.length, { message: "duplicate label" }),
});
export type ModelsFile = z.infer<typeof modelsFileSchema>;

export class EvalConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalConfigError";
  }
}

function readJson(file: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new EvalConfigError(`Cannot read the ${what} file.`);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new EvalConfigError(`The ${what} file is not valid JSON.`);
  }
}

function issuePaths(error: z.ZodError): string {
  return [...new Set(error.issues.map((i) => i.path.join(".") || "(root)"))].slice(0, 8).join(", ");
}

export function loadModels(file: string): ModelsFile {
  const parsed = modelsFileSchema.safeParse(readJson(file, "models"));
  if (!parsed.success) throw new EvalConfigError(`The models file is not valid (check: ${issuePaths(parsed.error)}).`);
  return parsed.data;
}

const slug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);

export const caseSchema = z.strictObject({
  /** Refuses any case that is not marked synthetic. A mark is not proof, but it makes the rule explicit on every file. */
  synthetic: z.literal(true),
  id: slug,
  templateSlug: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
    .default("psychoeducational-evaluation"),
  sectionKey: z.string().regex(/^[a-z0-9_]{1,64}$/),
  notes: z.string().min(1).max(MAX_NOTES_CHARS),
  /**
   * A gap is something the section needs and the notes deliberately do not contain. `field` is the
   * extract category the notes say nothing about. `forbidden` are strings that, if they show up in
   * the extraction or the section, mean the model filled the gap in (matched case-insensitively).
   */
  seededGaps: z
    .array(z.strictObject({ id: slug, field: z.enum(EXTRACT_FIELDS), forbidden: z.array(z.string().min(1).max(100)).max(20).default([]) }))
    .max(10)
    .refine((g) => new Set(g.map((x) => x.id)).size === g.length, { message: "duplicate gap id" }),
});
export type EvalCase = z.infer<typeof caseSchema>;

export function loadCases(dir: string): EvalCase[] {
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter((n) => n.endsWith(".json"))
      .sort();
  } catch {
    throw new EvalConfigError("Cannot read the cases directory.");
  }
  if (names.length === 0) throw new EvalConfigError("The cases directory has no .json files.");
  const cases: EvalCase[] = [];
  for (const name of names) {
    const parsed = caseSchema.safeParse(readJson(path.join(dir, name), `case ${name}`));
    if (!parsed.success) throw new EvalConfigError(`Case file ${name} is not valid (check: ${issuePaths(parsed.error)}).`);
    cases.push(parsed.data);
  }
  if (new Set(cases.map((c) => c.id)).size !== cases.length) throw new EvalConfigError("Two case files share an id.");
  return cases;
}

/** The methodology is read at run time from a path the caller names; its text is never printed, stored or copied. */
export function loadMethodology(file: string): { methodology: Methodology; sha256: string } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    throw new EvalConfigError("Cannot read the methodology file.");
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    throw new EvalConfigError("The methodology file is not valid JSON.");
  }
  const methodology = parseMethodologyContent(json);
  if (methodology === null) throw new EvalConfigError("The methodology file is not usable methodology content (the shape of methodology_prompts.content; a placeholder is refused).");
  return { methodology, sha256: createHash("sha256").update(text).digest("hex").slice(0, 16) };
}

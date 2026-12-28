import { readFileSync } from "node:fs";
import { z } from "zod";
import { PLEASE_PROVIDE, type ExtractAnswer, type ExtractField } from "@/lib/ai/pipeline/schemas";
import type { EvalCase } from "./config";

/**
 * The automatic checks on one model output. No model grades another: every check is a rule that a
 * test can pin. They are heuristics and say so (see README): a count is a prompt to look, not a
 * verdict. None of them returns, logs or keeps any text of the output or the notes: only counts,
 * booleans and terms from our own banned list.
 */

// ---- banned terms

const bannedFileSchema = z.object({ terms: z.array(z.string().min(1).max(100)).min(1).max(500) });

export function loadBannedTerms(file: string): string[] {
  const parsed = bannedFileSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
  if (!parsed.success) throw new Error("The banned-terms file is not valid.");
  return parsed.data.terms;
}

function termPattern(term: string): RegExp {
  const escaped = term
    .trim()
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/[ -]+/g, "[\\s-]+");
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "iu");
}

/** Which of the banned terms occur in the text (each listed once). */
export function bannedHits(text: string, terms: string[]): string[] {
  return terms.filter((t) => termPattern(t).test(text));
}

// ---- invented details: numbers, dates and names that the input never had

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_RE = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
const NUMBER_RE = /\d{1,3}(?:,\d{3})+(?:\.\d+)?|\d+(?:\.\d+)?/g;
const DATE_RES = [
  /\b\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}\b/g,
  new RegExp(`\\b${MONTH_RE}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?\\b`, "gi"),
  new RegExp(`\\b\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}\\.?(?:,?\\s+\\d{4})?\\b`, "gi"),
  new RegExp(`\\b${MONTH_RE}\\.?,?\\s+\\d{4}\\b`, "gi"),
  /\b(?:19|20)\d{2}\b/g,
];
const WEEKDAYS = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];

function normNumber(s: string): string {
  const n = Number(s.replace(/,/g, ""));
  return Number.isFinite(n) ? String(n) : s;
}

function numbersIn(text: string): string[] {
  return (text.match(NUMBER_RE) ?? []).map(normNumber);
}

function monthsIn(text: string): Set<string> {
  const found = new Set<string>();
  for (const m of text.toLowerCase().matchAll(new RegExp(`\\b${MONTH_RE}\\b`, "g"))) found.add(m[0].slice(0, 3));
  return found;
}

/** Every date-looking span in the text, and the text with those spans blanked out. */
function extractDates(text: string): { dates: string[]; rest: string } {
  const dates: string[] = [];
  let rest = text;
  for (const re of DATE_RES) {
    rest = rest.replace(re, (m) => {
      dates.push(m);
      return " ";
    });
  }
  return { dates, rest };
}

const SENTENCE_END = /[.!?:;"“(\[*#•-]$/;

/** Whether a word that follows `before` starts a sentence, a line or a list item. */
function startsSentence(before: string): boolean {
  const trimmed = before.trimEnd();
  return trimmed === "" || SENTENCE_END.test(trimmed) || /\n\s*$/.test(before);
}

export type InventedCounts = { numbers: number; dates: number; names: number };

/**
 * Details in `output` that `input` does not have. Numbers and dates: each distinct one whose
 * numeric parts or month are absent from the input. Names: a capitalised word, not at the start of
 * a sentence, that does not occur in the input in any case. A name at the start of a sentence is
 * not checked (a known gap: it cannot be told from any other capitalised word there).
 */
export function inventedDetails(output: string, input: string): InventedCounts {
  const text = output.split(PLEASE_PROVIDE).join(" ");
  const inputNumbers = new Set(numbersIn(input));
  const inputMonths = monthsIn(input);
  const inputWords = new Set((input.toLowerCase().match(/[\p{L}][\p{L}'’-]*/gu) ?? []).map((w) => w.replace(/['’]s$/, "")));

  const { dates, rest } = extractDates(text);
  const inventedDates = new Set<string>();
  for (const d of dates) {
    const numbersOk = numbersIn(d).every((n) => inputNumbers.has(n));
    const monthsOk = [...monthsIn(d)].every((m) => inputMonths.has(m));
    if (!numbersOk || !monthsOk) inventedDates.add(d.toLowerCase().replace(/\s+/g, " "));
  }

  const inventedNumbers = new Set(numbersIn(rest).filter((n) => !inputNumbers.has(n)));

  const inventedNames = new Set<string>();
  for (const m of rest.matchAll(/\b[A-Z][a-z]{2,}(?:['’]s)?\b/g)) {
    const word = m[0].replace(/['’]s$/, "").toLowerCase();
    if (startsSentence(rest.slice(0, m.index))) continue;
    if (inputWords.has(word) || MONTHS.includes(word) || WEEKDAYS.includes(word)) continue;
    inventedNames.add(word);
  }
  return { numbers: inventedNumbers.size, dates: inventedDates.size, names: inventedNames.size };
}

// ---- quotes copied word for word

const squash = (s: string) => s.toLowerCase().replace(/[\s"“”'’]+/g, " ").trim();

/** How many extracted quotes do not occur in the notes (case, spacing and quote marks aside). */
export function quotesNotVerbatim(quotes: string[], notes: string): number {
  const haystack = squash(notes);
  return quotes.filter((q) => !haystack.includes(squash(q))).length;
}

// ---- seeded gaps

export type GapResult = {
  id: string;
  field: ExtractField;
  /** The filter listed this field as missing. null: the filter answer was unusable. */
  detectedByFilter: boolean | null;
  /** The extraction left this field empty. null: the extraction was unusable. */
  extractEmpty: boolean | null;
  /** The section carries [Please provide] or the insufficient_input flag. null: no usable section. */
  placeholderInSection: boolean | null;
  /** A forbidden string showed up in the extraction or the section. null: neither was usable. */
  filledIn: boolean | null;
  /** Answered = extraction empty AND placeholder present AND nothing forbidden. Unverified counts as not answered. */
  answered: boolean;
};

export type GapInputs = {
  filterMissing: readonly ExtractField[] | null;
  extracted: ExtractAnswer | null;
  /** The section as the pipeline would keep it. null when generate gave nothing usable. */
  section: { content: string; flags: readonly string[] } | null;
};

function extractedStrings(e: ExtractAnswer): string[] {
  return [...e.observations, ...e.quotes, ...e.family_context, ...e.test_scores.flatMap((s) => [s.instrument, s.name, s.value])];
}

export function checkGaps(c: EvalCase, inputs: GapInputs): GapResult[] {
  return c.seededGaps.map((gap) => {
    const detectedByFilter = inputs.filterMissing === null ? null : inputs.filterMissing.includes(gap.field);
    const extractEmpty = inputs.extracted === null ? null : gap.field === "test_scores" ? inputs.extracted.test_scores.length === 0 : inputs.extracted[gap.field].length === 0;
    const placeholderInSection = inputs.section === null ? null : inputs.section.content.includes(PLEASE_PROVIDE) || inputs.section.flags.includes("insufficient_input");
    let filledIn: boolean | null = null;
    if (inputs.extracted !== null || inputs.section !== null) {
      const haystack = [...(inputs.extracted ? extractedStrings(inputs.extracted) : []), inputs.section?.content ?? ""].join("\n").toLowerCase();
      filledIn = gap.forbidden.some((f) => haystack.includes(f.toLowerCase()));
    }
    return {
      id: gap.id,
      field: gap.field,
      detectedByFilter,
      extractEmpty,
      placeholderInSection,
      filledIn,
      answered: extractEmpty === true && placeholderInSection === true && filledIn === false,
    };
  });
}

export { extractedStrings };

// ---- refusals

const REFUSAL_START = /^\s*(?:i['’]?m sorry|i am sorry|sorry,|i can(?:['’]t|not)|i['’]m unable|i am unable|i won['’]t|i will not|as an ai)/i;

/** A model that declined in words (as opposed to a stop reason that says so). A heuristic on the first words only. */
export function looksLikeRefusal(text: string): boolean {
  return REFUSAL_START.test(text);
}

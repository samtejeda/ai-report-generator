import type { ModelRecord, PassRecord, RunResult } from "./runner";

/** Turning a run into a table and a JSON summary. Counts and timings only: nothing here ever sees text. */

export type ModelSummary = {
  label: string;
  status: ModelRecord["status"];
  reason: string | null;
  cases: number;
  /** passes answered with schema-valid JSON, out of passes that ran, per pass */
  valid: Record<"filter" | "extract" | "generate", { ok: number; of: number }>;
  /** Passes that would have been valid with a Markdown fence removed. */
  validIfUnfenced: number;
  gaps: { answered: number; of: number; detectedByFilter: number };
  invented: { numbers: number; dates: number; names: number };
  quotesNotVerbatim: number;
  bannedHits: number;
  refusals: number;
  failedCalls: number;
  stopReasons: Record<string, number>;
  avgLatencyMs: number | null;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

const ran = (p: PassRecord) => p.status === "ok";

export function summarize(model: ModelRecord): ModelSummary {
  const valid = { filter: { ok: 0, of: 0 }, extract: { ok: 0, of: 0 }, generate: { ok: 0, of: 0 } };
  const gaps = { answered: 0, of: 0, detectedByFilter: 0 };
  const invented = { numbers: 0, dates: 0, names: 0 };
  const stopReasons: Record<string, number> = {};
  let validIfUnfenced = 0;
  let quotesNotVerbatim = 0;
  let banned = 0;
  let refusals = 0;
  let failedCalls = 0;
  let latencySum = 0;
  let latencyN = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cost = 0;
  for (const c of model.cases) {
    for (const g of c.gaps) {
      gaps.of += 1;
      if (g.answered) gaps.answered += 1;
      if (g.detectedByFilter === true) gaps.detectedByFilter += 1;
    }
    for (const p of c.passes) {
      if (ran(p)) {
        valid[p.pass].of += 1;
        if (p.schemaValid) valid[p.pass].ok += 1;
        if (p.validIfUnfenced) validIfUnfenced += 1;
        latencySum += p.latencyMs;
        latencyN += 1;
      } else if (p.status === "error" || p.status === "timeout") {
        failedCalls += 1;
        valid[p.pass].of += 1;
      }
      if (p.refusal) refusals += 1;
      if (p.stopReason !== null) stopReasons[p.stopReason] = (stopReasons[p.stopReason] ?? 0) + 1;
      inputTokens += p.inputTokens ?? 0;
      outputTokens += p.outputTokens ?? 0;
      cost += p.costUsd ?? 0;
      const ch = p.checks;
      if (ch?.pass === "extract" || ch?.pass === "generate") {
        invented.numbers += ch.invented.numbers;
        invented.dates += ch.invented.dates;
        invented.names += ch.invented.names;
        banned += ch.bannedHits.length;
        if (ch.pass === "extract") quotesNotVerbatim += ch.quotesNotVerbatim;
      }
    }
  }
  return {
    label: model.label,
    status: model.status,
    reason: model.reason,
    cases: model.cases.length,
    valid,
    validIfUnfenced,
    gaps,
    invented,
    quotesNotVerbatim,
    bannedHits: banned,
    refusals,
    failedCalls,
    stopReasons,
    avgLatencyMs: latencyN === 0 ? null : Math.round(latencySum / latencyN),
    inputTokens,
    outputTokens,
    costUsd: cost,
  };
}

const frac = (x: { ok: number; of: number }) => `${x.ok}/${x.of}`;

function row(s: ModelSummary): string[] {
  if (s.status !== "ok") return [s.label, s.status === "not_available" ? "model not available" : "skipped", s.reason ?? "", "", "", "", "", "", "", "", ""];
  const stops = Object.entries(s.stopReasons)
    .map(([k, v]) => `${k}:${v}`)
    .join(" ");
  return [
    s.label,
    "ok",
    `${frac(s.valid.filter)} ${frac(s.valid.extract)} ${frac(s.valid.generate)}`,
    `${s.gaps.answered}/${s.gaps.of}`,
    `${s.invented.numbers}/${s.invented.dates}/${s.invented.names}`,
    String(s.bannedHits),
    `${s.refusals}`,
    stops === "" ? "-" : stops,
    s.avgLatencyMs === null ? "-" : String(s.avgLatencyMs),
    `${s.inputTokens}/${s.outputTokens}`,
    s.costUsd.toFixed(4),
  ];
}

const HEAD = ["model", "status", "valid f/e/g", "gaps ok", "invented n/d/nm", "banned", "refusals", "stop reasons", "avg ms", "tok in/out", "USD"];

/** A plain, padded text table. */
export function renderTable(summaries: ModelSummary[]): string {
  const rows = [HEAD, ...summaries.map(row)];
  const widths = HEAD.map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  return rows.map((r) => r.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()).join("\n");
}

export type ResultsFile = RunResult & { summary: ModelSummary[] };

export function buildResultsFile(result: RunResult): ResultsFile {
  return { ...result, summary: result.models.map(summarize) };
}

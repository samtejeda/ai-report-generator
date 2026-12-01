import type { Check } from "./smoke-lib.mjs";
export function runChecks(io: {
  base: string;
  checks: Check[];
  fetchImpl?: typeof fetch;
  log: (line: string) => void;
  isAlive?: () => boolean;
  timeoutMs?: number;
}): Promise<{ id: string; ok: boolean; reason?: string }[]>;
export function runSmoke(io: {
  base: string;
  readOnly?: boolean;
  label?: string;
  fetchImpl?: typeof fetch;
  rng?: () => number;
  runId?: string;
  log?: (line: string) => void;
  mask?: (text: string) => string;
  showExcerpts?: boolean;
  isAlive?: () => boolean;
  finish?: () => Promise<{ logText: string; serverExit: { code: number | null; signal: string | null } | null }>;
  timeoutMs?: number;
}): Promise<{ exitCode: number; problems: string[]; results: { id: string; ok: boolean }[] }>;
export function main(argv: string[]): Promise<number>;

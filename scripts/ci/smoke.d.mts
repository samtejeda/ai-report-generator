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
  warmUpTimeoutMs?: number;
  clock?: () => number;
  image?: boolean;
  signedIn?: { credentials: { email: string; password: string }; countSessions?: () => Promise<number>; now?: () => number };
}): Promise<{ exitCode: number; problems: string[]; results: { id: string; ok: boolean }[] }>;
export const REQUEST_TIMEOUT_MS: number;
export const WARMUP_TIMEOUT_MS: number;
export function warmUp(io: {
  base: string;
  fetchImpl?: typeof fetch;
  log: (line: string) => void;
  label: string;
  timeoutMs?: number;
  clock?: () => number;
}): Promise<{ status: number | null; ms: number }>;
export function runImageChecks(io: {
  base: string;
  fetchImpl?: typeof fetch;
  log: (line: string) => void;
  timeoutMs?: number;
}): Promise<{ id: string; ok: boolean; reason?: string }[]>;
export function writePrivateFile(file: string, text: string): void;
export function main(argv: string[]): Promise<number>;

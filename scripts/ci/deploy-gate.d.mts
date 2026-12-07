export function parseArgs(argv: string[]): { repo?: string; sha?: string; ref?: string };
export function runGate(io: {
  repo?: string;
  sha?: string;
  ref?: string;
  token?: string;
  fetchImpl?: typeof fetch;
  log?: (line: string) => void;
}): Promise<{ code: 0 | 1 | 2; sha?: string; tag?: string }>;
export function main(argv: string[], token: string, log?: (line: string) => void): Promise<number>;

export const ALLOWED_ENV_NAMES: string[];
export const EXPECTED_USER: string;
export const EXPECTED_PORT: string;
export const EXPECTED_CMD: string[];
export const SEARCH_ROOTS: string[];
export const FORBIDDEN_NAMES: string[];
export function auditConfig(inspect: unknown): string[];
export function safePath(value: unknown, max?: number): string;
export function findCommand(): string;
export function auditImage(io: {
  image: string;
  sentinel?: string;
  docker?: (args: string[]) => { status: number | null; stdout: string };
  log?: (line: string) => void;
}): { ok: boolean; findings: string[] };
export function main(argv: string[]): number;

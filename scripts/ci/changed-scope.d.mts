export type Decision = { docsOnly: boolean; reason: string; total: number; firstOther?: string };
export const DOCS_DIRS: string[];
export function isDocsPath(path: string): boolean;
export function classify(paths: string[]): Decision;
export function parseNameZ(output: string): string[];
export function safeName(name: string, max?: number): string;
export function decide(io: { eventName: string; git?: (args: string[]) => string }): Decision;
export function describe(d: Decision): string;
export function main(argv: string[]): number;

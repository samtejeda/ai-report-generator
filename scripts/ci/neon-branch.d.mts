export const API_BASE: string;
export const NAME_PREFIX: string;
export const TTL_SECONDS: number;
export const SWEEP_MAX_AGE_SECONDS: number;
export const COMPUTE_MIN_CU: number;
export const COMPUTE_MAX_CU: number;
export class Fail extends Error {}
type Env = Record<string, string | undefined>;
type BaseIo = { env: Env; fetch: typeof fetch; sleep: (ms: number) => Promise<void>; now: () => number; log: (line: string) => void };
export function branchName(env: Env, suffix?: string): string;
export function readApiSettings(env: Env): { key: string; project: string };
export function isDeletableCiBranch(b: unknown): boolean;
export function connectionFromCreateResponse(created: unknown, name: string): { url: string; host: string; password: string; branchId: string; endpointId: string };
export function createBranch(io: BaseIo & { appendEnv: (text: string) => void }): Promise<{ name: string }>;
export function deleteBranch(io: BaseIo): Promise<number>;
export function sweep(io: BaseIo): Promise<number>;
export function waitForDatabase(io: { env: Env; sleep: (ms: number) => Promise<void>; log: (line: string) => void; connect: (url: string) => Promise<void> }): Promise<void>;
export function main(argv: string[], env?: Env): Promise<number>;

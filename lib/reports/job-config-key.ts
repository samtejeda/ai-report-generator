import { createHash } from "node:crypto";

/**
 * The `config_key` of a generation job (docs/ASYNC-GENERATION.md, sections 2 and 5): a SHA-256 hex of the
 * practice's inference endpoint and model_config as they were when the job was queued. The runner computes
 * the same value from the organization row it reads at run time and refuses to call any model when the two
 * differ, so a settings change between the request and the run is a deliberate owner change that ends the job
 * as `config_changed`, never a silent switch to another endpoint or model.
 *
 * The key is a one-way digest: the endpoint is not stored in the job and cannot be read back from the key.
 * Pure and deterministic: object keys are sorted at every depth, so the order jsonb happens to return them in
 * does not change the key. An unset model_config (null) and an empty one ({}) are the same configuration, as
 * parseModelConfig treats them.
 */

export const CONFIG_KEY_PATTERN = /^[0-9a-f]{64}$/;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)]),
    );
  }
  return value;
}

export function generationConfigKey(endpoint: string | null | undefined, modelConfig: unknown): string {
  const material = JSON.stringify({ v: 1, endpoint: endpoint ?? null, modelConfig: canonical(modelConfig ?? {}) });
  return createHash("sha256").update(material).digest("hex");
}

/** True when the configuration now is the one the job was queued with. A malformed stored key never matches. */
export function configKeyMatches(storedKey: string | null | undefined, endpoint: string | null | undefined, modelConfig: unknown): boolean {
  if (typeof storedKey !== "string" || !CONFIG_KEY_PATTERN.test(storedKey)) return false;
  return storedKey === generationConfigKey(endpoint, modelConfig);
}

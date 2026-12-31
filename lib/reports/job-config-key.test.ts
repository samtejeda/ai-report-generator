import { describe, expect, it } from "vitest";
import { CONFIG_KEY_PATTERN, configKeyMatches, generationConfigKey } from "./job-config-key";

const ENDPOINT = "https://synthetic-box.synthtail.ts.net";

describe("generationConfigKey", () => {
  it("is a 64-character lower-case hex SHA-256, and the same input gives the same key", () => {
    const key = generationConfigKey(ENDPOINT, { worker: "qwen3:8b", filter: "qwen3:1.7b" });
    expect(key).toMatch(CONFIG_KEY_PATTERN);
    expect(generationConfigKey(ENDPOINT, { worker: "qwen3:8b", filter: "qwen3:1.7b" })).toBe(key);
  });

  it("does not depend on the order the model_config keys arrive in, at any depth", () => {
    expect(generationConfigKey(ENDPOINT, { worker: "a", filter: "b" })).toBe(generationConfigKey(ENDPOINT, { filter: "b", worker: "a" }));
    expect(generationConfigKey(ENDPOINT, { x: { b: 1, a: 2 } })).toBe(generationConfigKey(ENDPOINT, { x: { a: 2, b: 1 } }));
  });

  it("changes when the endpoint changes", () => {
    expect(generationConfigKey("https://other-box.synthtail.ts.net", {})).not.toBe(generationConfigKey(ENDPOINT, {}));
    expect(generationConfigKey(null, {})).not.toBe(generationConfigKey(ENDPOINT, {}));
  });

  it("changes when any model tag in model_config changes, or a key is added or removed", () => {
    const base = generationConfigKey(ENDPOINT, { worker: "qwen3:8b" });
    expect(generationConfigKey(ENDPOINT, { worker: "qwen3:1.7b" })).not.toBe(base);
    expect(generationConfigKey(ENDPOINT, { worker: "qwen3:8b", filter: "qwen3:1.7b" })).not.toBe(base);
    expect(generationConfigKey(ENDPOINT, {})).not.toBe(base);
  });

  it("treats an unset model_config and an empty one as the same configuration (as parseModelConfig does)", () => {
    expect(generationConfigKey(ENDPOINT, null)).toBe(generationConfigKey(ENDPOINT, {}));
    expect(generationConfigKey(ENDPOINT, undefined)).toBe(generationConfigKey(ENDPOINT, {}));
  });

  it("is a one-way digest: neither the endpoint nor a model tag appears in it", () => {
    const key = generationConfigKey(ENDPOINT, { worker: "qwen3:8b" });
    expect(key).not.toContain("synthetic");
    expect(key).not.toContain("qwen");
  });
});

describe("configKeyMatches", () => {
  const model = { worker: "qwen3:8b" };
  const key = generationConfigKey(ENDPOINT, model);

  it("matches only the configuration the key was made from", () => {
    expect(configKeyMatches(key, ENDPOINT, { worker: "qwen3:8b" })).toBe(true);
    expect(configKeyMatches(key, ENDPOINT, { worker: "qwen3:1.7b" })).toBe(false);
    expect(configKeyMatches(key, "https://other-box.synthtail.ts.net", model)).toBe(false);
    expect(configKeyMatches(key, null, model)).toBe(false);
  });

  it("never matches a missing or malformed stored key", () => {
    for (const bad of [null, undefined, "", "abc", key.toUpperCase(), `${key}0`, key.slice(1)]) expect(configKeyMatches(bad, ENDPOINT, model)).toBe(false);
  });
});

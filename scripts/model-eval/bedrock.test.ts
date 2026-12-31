import { describe, expect, it, vi } from "vitest";
import { createBedrockClient, SdkMissingError, type BedrockSdk } from "./bedrock";

function fakeSdk(response: unknown) {
  const seen: { config?: unknown; input?: unknown; options?: unknown } = {};
  const sdk: BedrockSdk = {
    BedrockRuntimeClient: class {
      constructor(config: { region: string; profile?: string }) {
        seen.config = config;
      }
      async send(command: unknown, options?: { abortSignal?: AbortSignal }) {
        seen.input = (command as { input: unknown }).input;
        seen.options = options;
        return response;
      }
    },
    ConverseCommand: class {
      constructor(public input: unknown) {}
    },
  };
  return { sdk, seen };
}

describe("createBedrockClient", () => {
  it("sends one Converse request, keeps only answer text, and maps usage and stop reason", async () => {
    const { sdk, seen } = fakeSdk({
      output: { message: { content: [{ reasoningContent: { reasoningText: "private thoughts" } }, { text: '{"a":' }, { text: "1}" }] } },
      stopReason: "end_turn",
      usage: { inputTokens: 11, outputTokens: 7 },
    });
    const client = await createBedrockClient({ region: "us-east-2", profile: "eval", sdk });
    const signal = new AbortController().signal;
    const out = await client.converse({ modelId: "m", system: "SYS", prompt: "USER", maxTokens: 99, temperature: 0, signal });
    expect(out).toEqual({ text: '{"a":1}', stopReason: "end_turn", inputTokens: 11, outputTokens: 7 });
    expect(seen.config).toEqual({ region: "us-east-2", profile: "eval" });
    expect(seen.input).toEqual({
      modelId: "m",
      system: [{ text: "SYS" }],
      messages: [{ role: "user", content: [{ text: "USER" }] }],
      inferenceConfig: { maxTokens: 99, temperature: 0 },
    });
    expect(seen.options).toEqual({ abortSignal: signal });
  });

  it("leaves temperature and profile out when not set, and tolerates missing usage", async () => {
    const { sdk, seen } = fakeSdk({ output: { message: { content: [] } } });
    const client = await createBedrockClient({ region: "us-east-2", sdk });
    const out = await client.converse({ modelId: "m", system: "S", prompt: "P", maxTokens: 5, temperature: null, signal: new AbortController().signal });
    expect(out).toEqual({ text: "", stopReason: null, inputTokens: null, outputTokens: null });
    expect(seen.config).toEqual({ region: "us-east-2" });
    expect((seen.input as { inferenceConfig: object }).inferenceConfig).toEqual({ maxTokens: 5 });
  });

  it("says plainly when the SDK package is not installed", async () => {
    // It is a devDependency, so it is present here but not after `npm ci --omit=dev`: make loading it by name fail.
    vi.doMock("@aws-sdk/client-bedrock-runtime", () => {
      throw new Error("not installed");
    });
    await expect(createBedrockClient({ region: "us-east-2" })).rejects.toBeInstanceOf(SdkMissingError);
    vi.doUnmock("@aws-sdk/client-bedrock-runtime");
  });
});

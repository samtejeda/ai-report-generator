import type { ConverseClient, ConverseRequest, ConverseResponse } from "./runner";

/**
 * The one real adapter: Amazon Bedrock's Converse API, which takes the same request shape for every
 * model that supports it, so there is one code path for all candidates. The AWS SDK is loaded here
 * and only here, only on a real run (--run), by name at run time: a dry run, the tests and the
 * typecheck never load or need it. It is not a dependency of the app yet; see README.md.
 *
 * Credentials: the SDK's standard provider chain, optionally through a named profile. Nothing in
 * this file reads, prints or stores a key, and no function takes one.
 */

const SDK_PACKAGE = "@aws-sdk/client-bedrock-runtime";

/** The small part of the SDK this adapter uses; a fake with this shape stands in for it in tests. */
export type BedrockSdk = {
  BedrockRuntimeClient: new (config: { region: string; profile?: string }) => {
    send(command: unknown, options?: { abortSignal?: AbortSignal }): Promise<unknown>;
  };
  ConverseCommand: new (input: unknown) => unknown;
};

export class SdkMissingError extends Error {
  constructor() {
    super(`The AWS SDK package ${SDK_PACKAGE} is not installed. See scripts/model-eval/README.md.`);
    this.name = "SdkMissingError";
  }
}

async function loadSdk(): Promise<BedrockSdk> {
  try {
    // A variable specifier on purpose: the package is optional, so the typechecker must not resolve it.
    return (await import(SDK_PACKAGE)) as BedrockSdk;
  } catch {
    throw new SdkMissingError();
  }
}

type ConverseOutput = {
  output?: { message?: { content?: Array<{ text?: string }> } };
  stopReason?: string;
  usage?: { inputTokens?: number; outputTokens?: number };
};

export async function createBedrockClient(options: { region: string; profile?: string; sdk?: BedrockSdk }): Promise<ConverseClient> {
  const sdk = options.sdk ?? (await loadSdk());
  const client = new sdk.BedrockRuntimeClient({ region: options.region, ...(options.profile ? { profile: options.profile } : {}) });
  return {
    async converse(request: ConverseRequest): Promise<ConverseResponse> {
      const command = new sdk.ConverseCommand({
        modelId: request.modelId,
        system: [{ text: request.system }],
        messages: [{ role: "user", content: [{ text: request.prompt }] }],
        inferenceConfig: { maxTokens: request.maxTokens, ...(request.temperature === null ? {} : { temperature: request.temperature }) },
      });
      const response = (await client.send(command, { abortSignal: request.signal })) as ConverseOutput;
      // Only answer text blocks: a model's separate reasoning blocks are not its answer and are not kept.
      const text = (response.output?.message?.content ?? []).map((b) => (typeof b.text === "string" ? b.text : "")).join("");
      return { text, stopReason: response.stopReason ?? null, inputTokens: response.usage?.inputTokens ?? null, outputTokens: response.usage?.outputTokens ?? null };
    },
  };
}

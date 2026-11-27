import type { Api, AssistantMessage, Model, Usage } from "@earendil-works/pi-ai";

/** Anthropic Messages model with Opus 5.5 prices and a 5-minute cache, as pi's catalogue declares it. */
export function anthropicModel(overrides: Partial<Model<Api>> = {}): Model<Api> {
  return {
    id: "claude-opus-5-5",
    name: "Claude Opus 5.5",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://invalid.example",
    reasoning: true,
    input: ["text"],
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    contextWindow: 1_000_000,
    maxTokens: 64_000,
    promptCache: { short: 300, long: 3600 },
    compat: { forceAdaptiveThinking: true },
    ...overrides,
  } as Model<Api>;
}

export function usage(promptTokens: number, output = 1): Usage {
  return {
    input: 2,
    output,
    cacheRead: promptTokens - 2,
    cacheWrite: 0,
    totalTokens: promptTokens + output,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function assistant(model: Model<Api>, promptTokens: number): AssistantMessage {
  return {
    role: "assistant",
    api: model.api,
    provider: model.provider,
    model: model.id,
    timestamp: Date.now(),
    content: [{ type: "text", text: "ok" }],
    stopReason: "stop",
    usage: usage(promptTokens),
  } as AssistantMessage;
}

export const MINUTE = 60_000;

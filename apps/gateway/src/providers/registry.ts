import type { GatewayConfig } from "../config.js";
import { createGeminiAdapter } from "./gemini.js";
import { createMockAdapter } from "./mock.js";
import { createOpenAiAdapter } from "./openai.js";
import type { ProviderAdapter } from "./types.js";

export interface ProviderRegistry {
  get(provider: string): ProviderAdapter | undefined;
  has(provider: string): boolean;
  list(): string[];
}

export interface CreateProviderRegistryOptions {
  config: GatewayConfig;
  fetchImpl?: typeof fetch;
}

export function createProviderRegistry(
  options: CreateProviderRegistryOptions,
): ProviderRegistry {
  const { config, fetchImpl } = options;
  const secrets = [config.openaiApiKey, config.geminiApiKey];

  const adapters = new Map<string, ProviderAdapter>([
    [
      "mock",
      createMockAdapter({
        baseUrl: config.mockLlmBaseUrl,
        secrets,
        fetchImpl,
      }),
    ],
    [
      "openai",
      createOpenAiAdapter({
        baseUrl: config.openaiBaseUrl,
        apiKey: config.openaiApiKey,
        secrets,
        fetchImpl,
      }),
    ],
    [
      "gemini",
      createGeminiAdapter({
        baseUrl: config.geminiBaseUrl,
        apiKey: config.geminiApiKey,
        secrets,
        fetchImpl,
      }),
    ],
  ]);

  return {
    get(provider: string) {
      return adapters.get(provider);
    },
    has(provider: string) {
      return adapters.has(provider);
    },
    list() {
      return [...adapters.keys()];
    },
  };
}

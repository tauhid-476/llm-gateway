import { createOpenAiCompatibleAdapter } from "./openai.js";
import type { ProviderAdapter } from "./types.js";

export interface MockProviderConfig {
  baseUrl: string;
  secrets: Array<string | undefined>;
  fetchImpl?: typeof fetch;
}

export function createMockAdapter(config: MockProviderConfig): ProviderAdapter {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  return createOpenAiCompatibleAdapter({
    name: "mock",
    endpointUrl: `${baseUrl}/v1/chat/completions`,
    requireApiKey: false,
    forwardMockHeaders: true,
    secrets: config.secrets,
    fetchImpl: config.fetchImpl,
  });
}

export interface ModelPricing {
  inputPer1MUsd: number;
  outputPer1MUsd: number;
}

const MODEL_PRICING: Record<string, ModelPricing> = {
  "mock-fast": { inputPer1MUsd: 1.0, outputPer1MUsd: 2.0 },
  "mock-smart": { inputPer1MUsd: 5.0, outputPer1MUsd: 15.0 },
  "mock-gpt-4o-mini": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 },
  "gpt-4o-mini": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 },
  "gpt-4o": { inputPer1MUsd: 2.5, outputPer1MUsd: 10.0 },
  "gpt-4.1": { inputPer1MUsd: 2.0, outputPer1MUsd: 8.0 },
  "gpt-4.1-mini": { inputPer1MUsd: 0.4, outputPer1MUsd: 1.6 },
  "gpt-4.1-nano": { inputPer1MUsd: 0.1, outputPer1MUsd: 0.4 },
  "o3-mini": { inputPer1MUsd: 1.1, outputPer1MUsd: 4.4 },
  "o4-mini": { inputPer1MUsd: 1.1, outputPer1MUsd: 4.4 },
  "gemini-2.5-flash": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 },
  "gemini-2.5-pro": { inputPer1MUsd: 1.25, outputPer1MUsd: 10.0 },
  "gemini-2.0-flash": { inputPer1MUsd: 0.1, outputPer1MUsd: 0.4 },
};

const MODEL_PREFIX_MATCHES: Array<[prefix: string, key: string]> = [
  ["gpt-4o-mini", "gpt-4o-mini"],
  ["gpt-4o", "gpt-4o"],
  ["gpt-4.1-mini", "gpt-4.1-mini"],
  ["gpt-4.1-nano", "gpt-4.1-nano"],
  ["gpt-4.1", "gpt-4.1"],
  ["o3-mini", "o3-mini"],
  ["o4-mini", "o4-mini"],
  ["gemini-2.5-flash", "gemini-2.5-flash"],
  ["gemini-2.5-pro", "gemini-2.5-pro"],
  ["gemini-2.0-flash", "gemini-2.0-flash"],
  ["mock-smart", "mock-smart"],
  ["mock-fast", "mock-fast"],
];

const PROVIDER_FALLBACK_PRICING: Record<string, ModelPricing> = {
  mock: { inputPer1MUsd: 1.0, outputPer1MUsd: 2.0 },
  openai: { inputPer1MUsd: 2.5, outputPer1MUsd: 10.0 },
  gemini: { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 },
};

const DEFAULT_FALLBACK_PRICING: ModelPricing = {
  inputPer1MUsd: 1.0,
  outputPer1MUsd: 3.0,
};

export function getModelPricing(provider?: string | null, model?: string | null): ModelPricing {
  const normalizedModel = (model ?? "").trim().toLowerCase();
  const normalizedProvider = (provider ?? "").trim().toLowerCase();

  if (normalizedModel) {
    const exact = MODEL_PRICING[normalizedModel];
    if (exact) {
      return exact;
    }

    for (const [prefix, key] of MODEL_PREFIX_MATCHES) {
      if (normalizedModel.startsWith(prefix)) {
        const matched = MODEL_PRICING[key];
        if (matched) {
          return matched;
        }
      }
    }
  }

  return PROVIDER_FALLBACK_PRICING[normalizedProvider] ?? DEFAULT_FALLBACK_PRICING;
}

export function calculateEstimatedCostUsd(options: {
  provider?: string | null;
  model?: string | null;
  promptTokens: number;
  completionTokens: number;
}): number {
  const pricing = getModelPricing(options.provider, options.model);
  const safePrompt = Math.max(0, Math.round(options.promptTokens));
  const safeCompletion = Math.max(0, Math.round(options.completionTokens));
  return (safePrompt * pricing.inputPer1MUsd + safeCompletion * pricing.outputPer1MUsd) / 1_000_000;
}

export function formatCostUsd(usd: number | null | undefined): string {
  if (usd === null || usd === undefined || !Number.isFinite(usd)) {
    return "—";
  }
  if (usd === 0) {
    return "$0.0000";
  }
  if (usd < 0.0001) {
    return `$${usd.toFixed(6)}`;
  }
  return `$${usd.toFixed(4)}`;
}

export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return "—";
  }
  if (ms >= 1000) {
    return `${(ms / 1000).toFixed(2)}s`;
  }
  return `${Math.round(ms)}ms`;
}

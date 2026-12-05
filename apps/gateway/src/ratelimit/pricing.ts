export interface ModelPricing {
  inputPer1MUsd: number;
  outputPer1MUsd: number;
}

export const NANODOLLARS_PER_USD = 1_000_000_000;

export const MODEL_PRICING: Record<string, ModelPricing> = {
  // Mock provider models (deterministic non-zero pricing for local/test USD budget enforcement)
  "mock-fast": { inputPer1MUsd: 1.0, outputPer1MUsd: 2.0 },
  "mock-smart": { inputPer1MUsd: 5.0, outputPer1MUsd: 15.0 },
  "mock-gpt-4o-mini": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 },

  // OpenAI models
  "gpt-4o-mini": { inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 },
  "gpt-4o": { inputPer1MUsd: 2.5, outputPer1MUsd: 10.0 },
  "gpt-4.1": { inputPer1MUsd: 2.0, outputPer1MUsd: 8.0 },
  "gpt-4.1-mini": { inputPer1MUsd: 0.4, outputPer1MUsd: 1.6 },
  "gpt-4.1-nano": { inputPer1MUsd: 0.1, outputPer1MUsd: 0.4 },
  "o3-mini": { inputPer1MUsd: 1.1, outputPer1MUsd: 4.4 },
  "o4-mini": { inputPer1MUsd: 1.1, outputPer1MUsd: 4.4 },

  // Gemini models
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

export function getModelPricing(
  provider: string,
  model: string,
  overrides?: Record<string, ModelPricing>,
): ModelPricing {
  const normalizedModel = model.trim().toLowerCase();
  const normalizedProvider = provider.trim().toLowerCase();

  if (overrides) {
    const directOverride = overrides[normalizedModel] ?? overrides[model];
    if (directOverride) {
      return directOverride;
    }
  }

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

  return PROVIDER_FALLBACK_PRICING[normalizedProvider] ?? DEFAULT_FALLBACK_PRICING;
}

/**
 * Converts a USD limit string (e.g. "0.002500" from PostgreSQL numeric(12, 6))
 * or number into exact integer nanodollars (1 USD = 1_000_000_000 nanodollars).
 */
export function parseUsdLimitToNanodollars(
  value: string | number | null | undefined,
): number | null {
  if (value === null || value === undefined) {
    return null;
  }

  const raw = typeof value === "number" ? value.toString() : value.trim();
  if (raw.length === 0) {
    return null;
  }

  const decimalMatch = /^(\d+)(?:\.(\d+))?$/.exec(raw);
  if (decimalMatch) {
    const intPart = Number.parseInt(decimalMatch[1] ?? "0", 10);
    const fracRaw = decimalMatch[2] ?? "";
    const fracPadded = fracRaw.padEnd(9, "0").slice(0, 9);
    const fracPart = Number.parseInt(fracPadded, 10);
    const total = intPart * NANODOLLARS_PER_USD + fracPart;
    return Number.isSafeInteger(total) ? total : null;
  }

  const numeric = Number(raw);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return null;
  }

  const scaled = Math.round(numeric * NANODOLLARS_PER_USD);
  return Number.isSafeInteger(scaled) ? scaled : null;
}

export function nanodollarsToUsd(nanodollars: number): number {
  return nanodollars / NANODOLLARS_PER_USD;
}

export function calculateCostNanodollars(
  pricing: ModelPricing,
  promptTokens: number,
  completionTokens: number,
): number {
  const safePrompt = Math.max(0, Math.round(promptTokens));
  const safeCompletion = Math.max(0, Math.round(completionTokens));

  // inputPer1MUsd USD per 1,000,000 tokens = inputPer1MUsd * 1,000 nanodollars per token.
  const promptCost = safePrompt * pricing.inputPer1MUsd * 1000;
  const completionCost = safeCompletion * pricing.outputPer1MUsd * 1000;
  return Math.max(0, Math.round(promptCost + completionCost));
}

export function calculateCostUsd(
  pricing: ModelPricing,
  promptTokens: number,
  completionTokens: number,
): number {
  return nanodollarsToUsd(calculateCostNanodollars(pricing, promptTokens, completionTokens));
}

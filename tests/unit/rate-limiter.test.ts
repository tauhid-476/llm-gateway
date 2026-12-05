import { describe, expect, it } from "vitest";
import {
  calculateCostNanodollars,
  calculateCostUsd,
  estimatePromptTokens,
  estimateRequestConsumption,
  getModelPricing,
  nanodollarsToUsd,
  parseUsdLimitToNanodollars,
  resolveEstimatedCompletionTokens,
} from "../../apps/gateway/src/ratelimit/index.js";

describe("rate limit pricing & token estimation", () => {
  it("parses USD budget strings into exact integer nanodollars without float drift", () => {
    expect(parseUsdLimitToNanodollars(null)).toBeNull();
    expect(parseUsdLimitToNanodollars(undefined)).toBeNull();
    expect(parseUsdLimitToNanodollars("")).toBeNull();
    expect(parseUsdLimitToNanodollars("0")).toBe(0);
    expect(parseUsdLimitToNanodollars("0.000000")).toBe(0);
    expect(parseUsdLimitToNanodollars("0.000001")).toBe(1_000);
    expect(parseUsdLimitToNanodollars("0.002500")).toBe(2_500_000);
    expect(parseUsdLimitToNanodollars("12.345678")).toBe(12_345_678_000);
    expect(parseUsdLimitToNanodollars(0.05)).toBe(50_000_000);
    expect(nanodollarsToUsd(2_500_000)).toBe(0.0025);
  });

  it("resolves exact, prefix, and provider fallback pricing and calculates exact costs", () => {
    const mockFast = getModelPricing("mock", "mock-fast");
    expect(mockFast).toEqual({ inputPer1MUsd: 1.0, outputPer1MUsd: 2.0 });

    const gpt4oMiniSnapshot = getModelPricing("openai", "gpt-4o-mini-2024-07-18");
    expect(gpt4oMiniSnapshot).toEqual({ inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 });

    const unknownGemini = getModelPricing("gemini", "gemini-future-experimental");
    expect(unknownGemini).toEqual({ inputPer1MUsd: 0.15, outputPer1MUsd: 0.6 });

    // 100 input @ $1/1M ($0.0001) + 200 output @ $2/1M ($0.0004) = $0.0005 = 500_000 nanodollars
    expect(calculateCostNanodollars(mockFast, 100, 200)).toBe(500_000);
    expect(calculateCostUsd(mockFast, 100, 200)).toBe(0.0005);
  });

  it("estimates prompt tokens and completion ceilings from max_tokens, max_completion_tokens, or default", () => {
    const baseMessages = [
      { role: "system", content: "You are concise." },
      { role: "user", content: "Hello world!" },
    ];

    const promptTokens = estimatePromptTokens({
      model: "fast",
      messages: baseMessages,
    });
    expect(promptTokens).toBeGreaterThan(10);

    expect(
      resolveEstimatedCompletionTokens(
        { model: "fast", messages: baseMessages, max_tokens: 250 },
        1024,
      ),
    ).toBe(250);

    expect(
      resolveEstimatedCompletionTokens(
        {
          model: "fast",
          messages: baseMessages,
          max_tokens: 250,
          max_completion_tokens: 120,
          n: 2,
        },
        1024,
      ),
    ).toBe(240);

    expect(
      resolveEstimatedCompletionTokens({ model: "fast", messages: baseMessages }, 1024),
    ).toBe(1024);

    const estimate = estimateRequestConsumption({
      request: {
        model: "fast",
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Describe this image" },
              { type: "image_url", image_url: { url: "https://example.com/cat.png" } },
            ],
          },
        ],
        max_tokens: 100,
      },
      provider: "mock",
      model: "mock-fast",
      defaultMaxTokens: 1024,
    });

    expect(estimate.estimatedPromptTokens).toBeGreaterThanOrEqual(85);
    expect(estimate.estimatedCompletionTokens).toBe(100);
    expect(estimate.estimatedTotalTokens).toBe(
      estimate.estimatedPromptTokens + estimate.estimatedCompletionTokens,
    );
    expect(estimate.estimatedCostNanodollars).toBeGreaterThan(0);
  });
});

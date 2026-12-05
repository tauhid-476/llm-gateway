import { describe, expect, it } from "vitest";
import {
  buildPromptCacheKey,
  canonicalJsonStringify,
  createReplaySseStream,
  isPromptCacheEligible,
  splitSseFrames,
} from "../../apps/gateway/src/cache/index.js";
import { loadConfig } from "../../apps/gateway/src/config.js";

describe("exact-match prompt cache key & helpers", () => {
  it("treats only temperature === 0 as eligible for exact-match caching", () => {
    expect(
      isPromptCacheEligible({
        model: "fast",
        messages: [{ role: "user", content: "hello" }],
        temperature: 0,
      }),
    ).toBe(true);

    expect(
      isPromptCacheEligible({
        model: "fast",
        messages: [{ role: "user", content: "hello" }],
        temperature: -0,
      }),
    ).toBe(true);

    for (const temperature of [undefined, null, 0.001, 0.5, 1, -0.1, Number.NaN, Infinity]) {
      expect(
        isPromptCacheEligible({
          model: "fast",
          messages: [{ role: "user", content: "hello" }],
          temperature: temperature as number | undefined,
        }),
      ).toBe(false);
    }
  });

  it("canonicalizes nested object keys and normalizes equivalent deterministic requests to identical cache keys", () => {
    const keyA = buildPromptCacheKey({
      modelAlias: "fast",
      request: {
        model: "fast",
        temperature: 0,
        messages: [
          { role: "system", content: "Be concise." },
          { role: "user", content: "What is 2+2?", name: "alice" },
        ],
        top_p: 1,
        n: 1,
        presence_penalty: 0,
        frequency_penalty: 0,
        stream: false,
        user: "user-123",
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "math",
            strict: true,
            schema: {
              type: "object",
              properties: { answer: { type: "number" } },
              required: ["answer"],
            },
          },
        },
      },
    });

    const keyB = buildPromptCacheKey({
      modelAlias: "  fast  ",
      request: {
        response_format: {
          json_schema: {
            schema: {
              required: ["answer"],
              properties: { answer: { type: "number" } },
              type: "object",
            },
            strict: true,
            name: "math",
          },
          type: "json_schema",
        },
        user: "different-user-999",
        stream: null,
        stop: null,
        messages: [
          { content: "Be concise.", role: "system" },
          { name: "alice", content: "What is 2+2?", role: "user" },
        ],
        temperature: 0.0,
        model: "fast",
        stream_options: { include_usage: false },
      },
    });

    expect(keyA).toBe(keyB);
    expect(keyA).toMatch(/^gw:cache:v1:[a-f0-9]{64}$/);
  });

  it("derives distinct cache keys when model alias, messages, stream mode, or generation parameters change", () => {
    const base = {
      model: "fast",
      temperature: 0,
      messages: [{ role: "user", content: "Explain caching." }],
    };

    const baseKey = buildPromptCacheKey({ modelAlias: "fast", request: base });

    expect(
      buildPromptCacheKey({ modelAlias: "smart", request: { ...base, model: "smart" } }),
    ).not.toBe(baseKey);

    expect(
      buildPromptCacheKey({
        modelAlias: "fast",
        request: { ...base, messages: [{ role: "user", content: "Explain caching!" }] },
      }),
    ).not.toBe(baseKey);

    expect(
      buildPromptCacheKey({ modelAlias: "fast", request: { ...base, stream: true } }),
    ).not.toBe(baseKey);

    expect(
      buildPromptCacheKey({ modelAlias: "fast", request: { ...base, max_tokens: 64 } }),
    ).not.toBe(baseKey);

    expect(
      buildPromptCacheKey({ modelAlias: "fast", request: { ...base, seed: 42 } }),
    ).not.toBe(baseKey);

    expect(
      buildPromptCacheKey({ modelAlias: "fast", request: { ...base, top_p: 0.8 } }),
    ).not.toBe(baseKey);
  });

  it("splits and replays SSE frames byte-for-byte", async () => {
    const rawSse = [
      'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}\n\n',
      'data: {"id":"chatcmpl-1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const frames = splitSseFrames(rawSse);
    expect(frames).toHaveLength(3);
    expect(frames.join("")).toBe(rawSse);

    const stream = createReplaySseStream(rawSse);
    const reassembled = await new Response(stream).text();
    expect(reassembled).toBe(rawSse);
  });

  it("canonicalJsonStringify handles -0 and undefined properties cleanly", () => {
    expect(canonicalJsonStringify({ b: -0, a: "x", c: undefined })).toBe('{"a":"x","b":0}');
  });

  it("parses PROMPT_CACHE_TTL_SECONDS in loadConfig", () => {
    expect(loadConfig({}).promptCacheTtlSeconds).toBe(3600);
    expect(loadConfig({ PROMPT_CACHE_TTL_SECONDS: "120" }).promptCacheTtlSeconds).toBe(120);
    expect(loadConfig({ PROMPT_CACHE_TTL_SECONDS: "0" }).promptCacheTtlSeconds).toBe(0);
    expect(loadConfig({ PROMPT_CACHE_TTL_SECONDS: "invalid" }).promptCacheTtlSeconds).toBe(3600);
  });
});

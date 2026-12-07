import { describe, expect, it } from "vitest";
import {
  consumeChatCompletionSseStream,
  parseSseLine,
  parseUsagePayload,
} from "../../apps/admin/lib/playground-sse.js";
import {
  calculateEstimatedCostUsd,
  formatCostUsd,
  formatDurationMs,
} from "../../apps/admin/lib/pricing.js";

describe("playground SSE parser and pricing helpers", () => {
  it("parses SSE delta, usage, and [DONE] lines accurately", () => {
    expect(parseSseLine("")).toBeNull();
    expect(parseSseLine(": keepalive")).toBeNull();
    expect(parseSseLine("data: [DONE]\r")).toEqual({ type: "done" });

    expect(
      parseSseLine(
        'data: {"id":"1","model":"mock-fast","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}',
      ),
    ).toEqual({
      type: "chunk",
      model: "mock-fast",
      deltaContent: "",
    });

    expect(
      parseSseLine(
        'data: {"id":"1","model":"mock-fallback","choices":[{"index":0,"delta":{"content":"Hello"}}]}',
      ),
    ).toEqual({
      type: "chunk",
      model: "mock-fallback",
      deltaContent: "Hello",
    });

    expect(
      parseSseLine(
        'data: {"id":"1","model":"mock-fast","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":8,"total_tokens":20}}',
      ),
    ).toEqual({
      type: "chunk",
      model: "mock-fast",
      deltaContent: "",
      usage: {
        promptTokens: 12,
        completionTokens: 8,
        totalTokens: 20,
      },
    });
  });

  it("consumes split SSE byte chunks incrementally without dropping tokens or usage", async () => {
    const rawSse = [
      'data: {"id":"1","model":"mock-fast","choices":[{"index":0,"delta":{"role":"assistant","content":""}}]}\n\n',
      'data: {"id":"1","model":"mock-fast","choices":[{"index":0,"delta":{"content":"Hello "}}]}\n\n',
      'data: {"id":"1","model":"mock-fast","choices":[{"index":0,"delta":{"content":"world!"}}]}\n\n',
      'data: {"id":"1","model":"mock-fast","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      "data: [DONE]\n\n",
    ].join("");

    const encoder = new TextEncoder();
    const bytes = encoder.encode(rawSse);
    // Split every 17 bytes to exercise line buffering across arbitrary boundaries.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 17) {
          controller.enqueue(bytes.slice(i, i + 17));
        }
        controller.close();
      },
    });

    const deltas: string[] = [];
    const result = await consumeChatCompletionSseStream(stream, {
      onDelta(delta) {
        deltas.push(delta);
      },
    });

    expect(deltas.join("")).toBe("Hello world!");
    expect(result.sawDone).toBe(true);
    expect(result.model).toBe("mock-fast");
    expect(result.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
    });
  });

  it("validates usage payloads and formats cost and latency", () => {
    expect(parseUsagePayload(null)).toBeNull();
    expect(parseUsagePayload({ prompt_tokens: 10, completion_tokens: 4 })).toEqual({
      promptTokens: 10,
      completionTokens: 4,
      totalTokens: 14,
    });

    const cost = calculateEstimatedCostUsd({
      provider: "mock",
      model: "mock-fast",
      promptTokens: 142,
      completionTokens: 310,
    });
    expect(cost).toBeCloseTo(0.000762, 8);
    expect(formatCostUsd(cost)).toBe("$0.0008");
    expect(formatCostUsd(0.000035)).toBe("$0.000035");
    expect(formatCostUsd(null)).toBe("—");

    expect(formatDurationMs(142.4)).toBe("142ms");
    expect(formatDurationMs(1180)).toBe("1.18s");
    expect(formatDurationMs(null)).toBe("—");
  });
});

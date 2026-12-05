import { describe, expect, it } from "vitest";

const MOCK_LLM_URL = process.env.MOCK_LLM_URL ?? "http://localhost:4000";

describe("Mock LLM Upstream Server", () => {
  it("reports healthy on GET /health", async () => {
    const response = await fetch(`${MOCK_LLM_URL}/health`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { status: string; service: string };
    expect(body).toEqual({ status: "ok", service: "mock-llm" });
  });

  it("handles non-streaming OpenAI-compatible chat completion requests", async () => {
    const response = await fetch(`${MOCK_LLM_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Say hello" }],
      }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      id: string;
      object: string;
      model: string;
      choices: Array<{
        index: number;
        message: { role: string; content: string };
        finish_reason: string;
      }>;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };

    expect(body.id).toMatch(/^chatcmpl-mock-/);
    expect(body.object).toBe("chat.completion");
    expect(body.model).toBe("gpt-4o-mini");
    expect(body.choices[0]?.message.role).toBe("assistant");
    expect(body.choices[0]?.message.content).toContain("Say hello");
    expect(body.choices[0]?.finish_reason).toBe("stop");
    expect(body.usage.total_tokens).toBe(
      body.usage.prompt_tokens + body.usage.completion_tokens,
    );
  });

  it("supports header-driven SSE streaming simulation", async () => {
    const response = await fetch(`${MOCK_LLM_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mock-stream": "true",
        "x-mock-response": "Hello streaming world",
        "x-mock-chunk-delay-ms": "1",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Stream test" }],
        stream_options: { include_usage: true },
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");

    const text = await response.text();
    const lines = text
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("data: "));

    expect(lines.at(-1)).toBe("data: [DONE]");

    const jsonChunks = lines
      .slice(0, -1)
      .map((line) => JSON.parse(line.slice("data: ".length)) as {
        object: string;
        choices: Array<{ delta?: { content?: string }; finish_reason?: string | null }>;
        usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
      });

    expect(jsonChunks.length).toBeGreaterThanOrEqual(3);
    expect(jsonChunks.every((chunk) => chunk.object === "chat.completion.chunk")).toBe(true);

    const assembled = jsonChunks
      .flatMap((chunk) => chunk.choices)
      .map((choice) => choice.delta?.content ?? "")
      .join("");
    expect(assembled).toBe("Hello streaming world");

    const usageChunk = jsonChunks.find((chunk) => chunk.usage !== undefined);
    expect(usageChunk?.usage?.total_tokens).toBeGreaterThan(0);
  });

  it("supports configurable TTFT delay via x-mock-ttft-ms header", async () => {
    const start = performance.now();
    const response = await fetch(`${MOCK_LLM_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mock-ttft-ms": "150",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Wait for TTFT" }],
      }),
    });
    const elapsedMs = performance.now() - start;

    expect(response.status).toBe(200);
    expect(elapsedMs).toBeGreaterThanOrEqual(135);
  });

  it("supports forced 429 and 500 responses via x-mock-status header", async () => {
    const res429 = await fetch(`${MOCK_LLM_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mock-status": "429",
        "x-mock-retry-after": "3",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Trigger 429" }],
      }),
    });

    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBe("3");
    const err429 = (await res429.json()) as { error: { type: string; code: string } };
    expect(err429.error.type).toBe("rate_limit_error");

    const res500 = await fetch(`${MOCK_LLM_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mock-status": "500",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Trigger 500" }],
      }),
    });

    expect(res500.status).toBe(500);
    const err500 = (await res500.json()) as { error: { type: string } };
    expect(err500.error.type).toBe("server_error");
  });
});

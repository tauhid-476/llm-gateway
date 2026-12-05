import { describe, expect, it } from "vitest";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";

describe("POST /v1/chat/completions (non-streaming proxy)", () => {
  it("proxies a non-streaming request to Mock LLM and returns an OpenAI-compatible JSON completion", async () => {
    const response = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mock-response": "Hello from the gateway walking skeleton!",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [
          { role: "system", content: "You are a helpful assistant." },
          { role: "user", content: "Ping?" },
        ],
        temperature: 0,
      }),
    });

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      id: string;
      object: string;
      created: number;
      model: string;
      choices: Array<{
        index: number;
        message: { role: string; content: string };
        finish_reason: string;
      }>;
      usage: {
        prompt_tokens: number;
        completion_tokens: number;
        total_tokens: number;
      };
    };

    expect(body.id).toMatch(/^chatcmpl-/);
    expect(body.object).toBe("chat.completion");
    expect(typeof body.created).toBe("number");
    expect(body.model).toBe("gpt-4o-mini");
    expect(body.choices).toHaveLength(1);
    expect(body.choices[0]).toEqual({
      index: 0,
      message: {
        role: "assistant",
        content: "Hello from the gateway walking skeleton!",
      },
      finish_reason: "stop",
    });
    expect(body.usage.prompt_tokens).toBeGreaterThan(0);
    expect(body.usage.completion_tokens).toBeGreaterThan(0);
    expect(body.usage.total_tokens).toBe(
      body.usage.prompt_tokens + body.usage.completion_tokens,
    );
  });

  it("propagates upstream 429 and 500 error responses cleanly", async () => {
    const res429 = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mock-status": "429",
        "x-mock-retry-after": "2",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });

    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBe("2");
    const err429 = (await res429.json()) as { error: { type: string } };
    expect(err429.error.type).toBe("rate_limit_error");

    const res500 = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-mock-status": "500",
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });

    expect(res500.status).toBe(500);
    const err500 = (await res500.json()) as { error: { type: string } };
    expect(err500.error.type).toBe("server_error");
  });

  it("rejects malformed payloads with 400", async () => {
    const response = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
    });

    expect(response.status).toBe(400);
    const body = (await response.json()) as { error: { type: string } };
    expect(body.error.type).toBe("invalid_request_error");
  });
});

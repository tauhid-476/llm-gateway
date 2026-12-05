import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import OpenAI from "openai";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import { createVirtualKeyRecord } from "../../apps/gateway/src/auth/virtual-keys.js";
import { loadConfig } from "../../apps/gateway/src/config.js";
import { createDb, createPostgresPool, virtualKeys } from "../../apps/gateway/src/db.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";
import type { StreamCompletionEvent } from "../../apps/gateway/src/routes/chat.js";
import { createSsePassthroughTransform } from "../../apps/gateway/src/streaming/sse.js";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";
const MOCK_LLM_URL = process.env.MOCK_LLM_URL ?? "http://localhost:4000";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5435/llm_gateway";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6380";

interface ParsedSseChunk {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: Array<{
    index: number;
    delta: { role?: string; content?: string };
    finish_reason: string | null;
  }>;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

describe("POST /v1/chat/completions (zero-buffering SSE streaming passthrough)", () => {
  const pool = createPostgresPool(DATABASE_URL);
  const db = createDb(pool);
  const cleanups: Array<() => Promise<void>> = [];
  let virtualKeyId = "";
  let virtualKey = "";

  beforeAll(async () => {
    const created = await createVirtualKeyRecord(db, {
      name: "integration-sse-streaming",
    });
    virtualKeyId = created.record.id;
    virtualKey = created.rawKey;
  });

  afterAll(async () => {
    await Promise.allSettled(cleanups.map((fn) => fn()));
    if (virtualKeyId) {
      await db.delete(virtualKeys).where(eq(virtualKeys.id, virtualKeyId));
    }
    await pool.end();
  });

  async function startLocalGateway(options?: {
    fetchImpl?: typeof fetch;
    onStreamComplete?: (event: StreamCompletionEvent) => void | Promise<void>;
    upstreamTimeoutMs?: number;
  }): Promise<string> {
    const config = {
      ...loadConfig(),
      mockLlmBaseUrl: MOCK_LLM_URL,
      ...(options?.upstreamTimeoutMs !== undefined
        ? { upstreamTimeoutMs: options.upstreamTimeoutMs }
        : {}),
    };
    const redis = createRedisClient(REDIS_URL);
    const app = createGatewayApp({
      config,
      postgres: pool,
      redis,
      db,
      fetchImpl: options?.fetchImpl,
      onStreamComplete: options?.onStreamComplete,
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });

    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
    });

    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    return `http://127.0.0.1:${address.port}`;
  }

  it("streams SSE chunks incrementally without full-response buffering, preserves ordering, injects stream_options, and terminates with [DONE]", async () => {
    const dispatchAt = performance.now();
    const response = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
        "x-mock-response": "Alpha Beta Gamma Delta Epsilon Zeta",
        "x-mock-ttft-ms": "40",
        "x-mock-chunk-delay-ms": "75",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Stream words incrementally" }],
        stream: true,
      }),
    });

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("cache-control")).toContain("no-cache");
    expect(response.body).not.toBeNull();

    const reader = response.body!.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    const eventArrivals: Array<{ elapsedMs: number; rawData: string }> = [];

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      let separatorIndex = buffer.indexOf("\n\n");
      while (separatorIndex !== -1) {
        const frame = buffer.slice(0, separatorIndex);
        buffer = buffer.slice(separatorIndex + 2);
        for (const line of frame.split("\n")) {
          const trimmed = line.trim();
          if (trimmed.startsWith("data:")) {
            eventArrivals.push({
              elapsedMs: performance.now() - dispatchAt,
              rawData: trimmed.slice(5).trim(),
            });
          }
        }
        separatorIndex = buffer.indexOf("\n\n");
      }
    }

    expect(eventArrivals.length).toBeGreaterThanOrEqual(5);
    expect(eventArrivals.at(-1)?.rawData).toBe("[DONE]");

    const firstEventMs = eventArrivals[0]!.elapsedMs;
    const finalEventMs = eventArrivals.at(-1)!.elapsedMs;
    // Incremental delivery: first chunk arrives well before the final [DONE] chunk.
    expect(finalEventMs - firstEventMs).toBeGreaterThanOrEqual(400);
    expect(firstEventMs).toBeLessThan(finalEventMs * 0.5);

    const jsonChunks = eventArrivals
      .slice(0, -1)
      .map((entry) => JSON.parse(entry.rawData) as ParsedSseChunk);

    expect(jsonChunks.every((chunk) => chunk.object === "chat.completion.chunk")).toBe(true);
    expect(jsonChunks.every((chunk) => chunk.model === "mock-fast")).toBe(true);
    expect(jsonChunks[0]?.choices[0]?.delta.role).toBe("assistant");

    const assembledText = jsonChunks
      .flatMap((chunk) => chunk.choices)
      .map((choice) => choice.delta.content ?? "")
      .join("");
    expect(assembledText).toBe("Alpha Beta Gamma Delta Epsilon Zeta");

    const stopChunk = jsonChunks.find((chunk) => chunk.choices[0]?.finish_reason === "stop");
    expect(stopChunk).toBeDefined();

    // Gateway injects stream_options: { include_usage: true } even when client omits it.
    const usageChunk = jsonChunks.at(-1);
    expect(usageChunk?.usage).toBeDefined();
    expect(usageChunk?.usage?.prompt_tokens).toBeGreaterThan(0);
    expect(usageChunk?.usage?.completion_tokens).toBeGreaterThan(0);
    expect(usageChunk?.usage?.total_tokens).toBe(
      usageChunk!.usage!.prompt_tokens + usageChunk!.usage!.completion_tokens,
    );
  });

  it("works end-to-end with the official OpenAI SDK in streaming mode", async () => {
    const client = new OpenAI({
      baseURL: `${GATEWAY_URL}/v1`,
      apiKey: virtualKey,
      maxRetries: 0,
    });

    const stream = await client.chat.completions.create(
      {
        model: "smart",
        messages: [{ role: "user", content: "Stream via OpenAI SDK" }],
        stream: true,
      },
      {
        headers: {
          "x-mock-response": "Hello SDK streaming",
          "x-mock-chunk-delay-ms": "10",
        },
      },
    );

    const contentParts: string[] = [];
    let observedModel = "";
    let observedUsage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;

    for await (const chunk of stream) {
      observedModel = chunk.model;
      const deltaContent = chunk.choices[0]?.delta?.content;
      if (deltaContent) {
        contentParts.push(deltaContent);
      }
      if (chunk.usage) {
        observedUsage = chunk.usage;
      }
    }

    expect(observedModel).toBe("mock-smart");
    expect(contentParts.join("")).toBe("Hello SDK streaming");
    expect(observedUsage).toBeDefined();
    expect(observedUsage!.total_tokens).toBe(
      observedUsage!.prompt_tokens + observedUsage!.completion_tokens,
    );
  });

  it("injects stream_options.include_usage=true upstream and captures TTFT and token usage on stream completion", async () => {
    const capturedEvents: StreamCompletionEvent[] = [];
    const capturedUpstreamBodies: Array<Record<string, unknown>> = [];

    let resolveEvent!: (event: StreamCompletionEvent) => void;
    const eventPromise = new Promise<StreamCompletionEvent>((resolve) => {
      resolveEvent = resolve;
    });

    const spyFetch: typeof fetch = async (input, init) => {
      if (typeof init?.body === "string") {
        capturedUpstreamBodies.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return fetch(input, init);
    };

    const baseUrl = await startLocalGateway({
      fetchImpl: spyFetch,
      onStreamComplete: (event) => {
        capturedEvents.push(event);
        resolveEvent(event);
      },
    });

    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
        "x-mock-ttft-ms": "150",
        "x-mock-chunk-delay-ms": "25",
        "x-mock-prompt-tokens": "42",
        "x-mock-completion-tokens": "17",
        "x-mock-response": "One two three four",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Measure TTFT and usage" }],
        stream: true,
        stream_options: { include_usage: false },
      }),
    });

    expect(response.status).toBe(200);
    await response.text();

    const completedEvent = await eventPromise;

    expect(capturedUpstreamBodies).toHaveLength(1);
    expect(capturedUpstreamBodies[0]?.stream_options).toEqual({ include_usage: true });

    expect(capturedEvents).toHaveLength(1);
    expect(completedEvent.virtualKeyId).toBe(virtualKeyId);
    expect(completedEvent.modelAlias).toBe("fast");
    expect(completedEvent.provider).toBe("mock");
    expect(completedEvent.upstreamModel).toBe("mock-fast");
    expect(completedEvent.completed).toBe(true);
    expect(completedEvent.aborted).toBe(false);
    expect(completedEvent.sawDone).toBe(true);
    expect(completedEvent.chunkCount).toBeGreaterThanOrEqual(4);
    expect(completedEvent.ttftMs).not.toBeNull();
    expect(completedEvent.ttftMs!).toBeGreaterThanOrEqual(135);
    expect(completedEvent.ttftMs!).toBeLessThan(350);
    expect(completedEvent.totalLatencyMs).toBeGreaterThanOrEqual(completedEvent.ttftMs! + 50);
    expect(completedEvent.usage).toEqual({
      promptTokens: 42,
      completionTokens: 17,
      totalTokens: 59,
    });
  });

  it("aborts the upstream stream cleanly on mid-stream client disconnect without unhandled errors", async () => {
    let upstreamSignalAborted = false;
    let upstreamStreamCanceled = false;
    let resolveAbortedSignal!: () => void;
    const upstreamAbortedPromise = new Promise<void>((resolve) => {
      resolveAbortedSignal = resolve;
    });

    let resolveEvent!: (event: StreamCompletionEvent) => void;
    const eventPromise = new Promise<StreamCompletionEvent>((resolve) => {
      resolveEvent = resolve;
    });

    const controlledUpstreamFetch: typeof fetch = async (_input, init) => {
      const signal = init?.signal;
      signal?.addEventListener(
        "abort",
        () => {
          upstreamSignalAborted = true;
          resolveAbortedSignal();
        },
        { once: true },
      );

      const encoder = new TextEncoder();
      let timer: ReturnType<typeof setInterval> | undefined;

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              `data: ${JSON.stringify({
                id: "chatcmpl-abort-test",
                object: "chat.completion.chunk",
                created: 1700000000,
                model: "mock-fast",
                choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
              })}\n\n`,
            ),
          );
          let count = 0;
          timer = setInterval(() => {
            if (signal?.aborted) {
              clearInterval(timer);
              return;
            }
            count += 1;
            controller.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({
                  id: "chatcmpl-abort-test",
                  object: "chat.completion.chunk",
                  created: 1700000000,
                  model: "mock-fast",
                  choices: [{ index: 0, delta: { content: `tok${count} ` }, finish_reason: null }],
                })}\n\n`,
              ),
            );
          }, 40);
        },
        cancel() {
          upstreamStreamCanceled = true;
          if (timer) clearInterval(timer);
        },
      });

      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      });
    };

    const baseUrl = await startLocalGateway({
      fetchImpl: controlledUpstreamFetch,
      onStreamComplete: (event) => {
        resolveEvent(event);
      },
    });

    const clientAbort = new AbortController();
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Disconnect mid-stream" }],
        stream: true,
      }),
      signal: clientAbort.signal,
    });

    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const firstRead = await reader.read();
    expect(firstRead.done).toBe(false);

    // Client disconnects mid-stream.
    clientAbort.abort();

    await expect(
      Promise.race([
        upstreamAbortedPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Upstream abort timed out")), 2000),
        ),
      ]),
    ).resolves.toBeUndefined();

    const completedEvent = await eventPromise;
    expect(upstreamSignalAborted).toBe(true);
    expect(upstreamStreamCanceled).toBe(true);
    expect(completedEvent.aborted).toBe(true);
    expect(completedEvent.completed).toBe(false);
    expect(completedEvent.sawDone).toBe(false);
    expect(completedEvent.ttftMs).not.toBeNull();
  });

  it("handles client disconnects mid-stream against the live Dockerized gateway and stays healthy", async () => {
    const clientAbort = new AbortController();

    const response = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
        "x-mock-response": "word1 word2 word3 word4 word5 word6 word7 word8 word9 word10",
        "x-mock-chunk-delay-ms": "100",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Abort live stream" }],
        stream: true,
      }),
      signal: clientAbort.signal,
    });

    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);

    clientAbort.abort();
    await reader.cancel().catch(() => {});

    // Verify gateway stays healthy and serves subsequent requests cleanly.
    const followUp = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
        "x-mock-response": "Still healthy",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Health check after abort" }],
      }),
    });

    expect(followUp.status).toBe(200);
    const body = (await followUp.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(body.choices[0]?.message.content).toBe("Still healthy");
  });

  it("forwards upstream 429 and 500 JSON errors cleanly even when stream: true is requested", async () => {
    const res429 = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
        "x-mock-status": "429",
        "x-mock-retry-after": "3",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Trigger 429 while streaming" }],
        stream: true,
      }),
    });

    expect(res429.status).toBe(429);
    expect(res429.headers.get("retry-after")).toBe("3");
    expect(res429.headers.get("content-type")).toContain("application/json");
    const err429 = (await res429.json()) as { error: { type: string } };
    expect(err429.error.type).toBe("rate_limit_error");

    const res500 = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
        "x-mock-status": "500",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Trigger 500 while streaming" }],
        stream: true,
      }),
    });

    expect(res500.status).toBe(500);
    expect(res500.headers.get("content-type")).toContain("application/json");
    const err500 = (await res500.json()) as { error: { type: string } };
    expect(err500.error.type).toBe("server_error");
  });

  it("parses SSE TTFT and usage accurately even when frames and UTF-8 bytes are split across arbitrary chunks", async () => {
    const payload = [
      `data: ${JSON.stringify({
        id: "chatcmpl-split",
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "mock-fast",
        choices: [{ index: 0, delta: { content: "Hi 🚀" }, finish_reason: null }],
      })}\n\n`,
      `data: ${JSON.stringify({
        id: "chatcmpl-split",
        object: "chat.completion.chunk",
        created: 1700000000,
        model: "mock-fast",
        choices: [],
        usage: { prompt_tokens: 11, completion_tokens: 4, total_tokens: 15 },
      })}\n\n`,
      "data: [DONE]\n\n",
    ].join("");

    const bytes = new TextEncoder().encode(payload);
    let capturedMetrics: {
      ttftMs: number | null;
      usage: { promptTokens: number; completionTokens: number; totalTokens: number } | null;
      chunkCount: number;
      completed: boolean;
      sawDone: boolean;
    } | null = null;

    let clock = 100;
    const { transform } = createSsePassthroughTransform({
      upstreamDispatchAt: 100,
      now: () => clock,
      onComplete: (metrics) => {
        capturedMetrics = metrics;
      },
    });

    const writer = transform.writable.getWriter();
    const reader = transform.readable.getReader();

    const receivedChunks: Uint8Array[] = [];
    const readAll = (async () => {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        receivedChunks.push(value);
      }
    })();

    // Feed 5 bytes at a time, advancing fake clock once the first full line completes.
    for (let i = 0; i < bytes.length; i += 5) {
      clock += 10;
      await writer.write(bytes.slice(i, i + 5));
    }
    await writer.close();
    await readAll;

    const reassembled = new TextDecoder("utf-8").decode(Buffer.concat(receivedChunks));
    expect(reassembled).toBe(payload);
    expect(capturedMetrics).not.toBeNull();
    expect(capturedMetrics!.completed).toBe(true);
    expect(capturedMetrics!.sawDone).toBe(true);
    expect(capturedMetrics!.chunkCount).toBe(2);
    expect(capturedMetrics!.ttftMs).toBeGreaterThan(0);
    expect(capturedMetrics!.usage).toEqual({
      promptTokens: 11,
      completionTokens: 4,
      totalTokens: 15,
    });
  });
});

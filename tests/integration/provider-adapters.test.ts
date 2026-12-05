import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { serve } from "@hono/node-server";
import { eq, inArray } from "drizzle-orm";
import OpenAI from "openai";
import { afterAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import { createVirtualKeyRecord } from "../../apps/gateway/src/auth/virtual-keys.js";
import { loadConfig } from "../../apps/gateway/src/config.js";
import {
  createDb,
  createPostgresPool,
  modelAliases,
  virtualKeys,
} from "../../apps/gateway/src/db.js";
import {
  createProviderRegistry,
  ProviderAdapterError,
} from "../../apps/gateway/src/providers/index.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";
import type { StreamCompletionEvent } from "../../apps/gateway/src/routes/chat.js";

const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5435/llm_gateway";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6380";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const text = Buffer.concat(chunks).toString("utf-8");
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

async function startHttpFakeServer(
  handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void,
): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch((err) => {
      if (!res.headersSent) {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { message: String(err) } }));
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address for fake server");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function getUnusedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  const port = address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

describe("OpenAI & Gemini Upstream Provider Adapters", () => {
  const pool = createPostgresPool(DATABASE_URL);
  const db = createDb(pool);
  const createdKeyIds: string[] = [];
  const createdAliases: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  async function issueKey(name: string) {
    const created = await createVirtualKeyRecord(db, { name });
    createdKeyIds.push(created.record.id);
    return created;
  }

  async function createAlias(
    prefix: string,
    provider: string,
    model: string,
    ttftTimeoutMs = 5000,
  ): Promise<string> {
    const alias = `${prefix}-${randomUUID().slice(0, 8)}`;
    createdAliases.push(alias);
    await db.insert(modelAliases).values({
      alias,
      targets: [{ provider, model }],
      ttftTimeoutMs,
      isActive: true,
    });
    return alias;
  }

  async function startLocalGateway(overrides: {
    openaiBaseUrl?: string;
    geminiBaseUrl?: string;
    openaiApiKey?: string;
    geminiApiKey?: string;
    upstreamTimeoutMs?: number;
    onStreamComplete?: (event: StreamCompletionEvent) => void | Promise<void>;
  }): Promise<string> {
    const config = {
      ...loadConfig(),
      ...overrides,
    };
    const redis = createRedisClient(REDIS_URL);
    const app = createGatewayApp({
      config,
      postgres: pool,
      redis,
      db,
      onStreamComplete: overrides.onStreamComplete,
    });

    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
    });

    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address for local gateway");
    }
    return `http://127.0.0.1:${address.port}`;
  }

  afterAll(async () => {
    await Promise.allSettled(cleanups.map((fn) => fn()));
    if (createdKeyIds.length > 0) {
      await db.delete(virtualKeys).where(inArray(virtualKeys.id, createdKeyIds));
    }
    if (createdAliases.length > 0) {
      await db.delete(modelAliases).where(inArray(modelAliases.alias, createdAliases));
    }
    await pool.end();
  });

  describe("OpenAI adapter against local HTTP fake endpoint", () => {
    it("forwards OpenAI payloads, sets Bearer auth, injects stream_options, and preserves non-streaming and SSE responses", async () => {
      const recorded: RecordedRequest[] = [];
      const fakeOpenAiKey = "sk-fake-openai-adapter-test-1234";

      const fakeOpenAi = await startHttpFakeServer(async (req, res) => {
        const body = await readJsonBody(req);
        recorded.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body,
        });

        if (req.url !== "/v1/chat/completions") {
          res.statusCode = 404;
          res.setHeader("content-type", "application/json");
          res.end(JSON.stringify({ error: { message: "Not found", type: "invalid_request_error" } }));
          return;
        }

        if (body.stream === true) {
          res.statusCode = 200;
          res.setHeader("content-type", "text/event-stream; charset=utf-8");
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-openai-stream-1",
              object: "chat.completion.chunk",
              created: 1700000100,
              model: "gpt-4o-mini",
              choices: [{ index: 0, delta: { role: "assistant", content: "Hello " }, finish_reason: null }],
            })}\n\n`,
          );
          await new Promise((r) => setTimeout(r, 40));
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-openai-stream-1",
              object: "chat.completion.chunk",
              created: 1700000100,
              model: "gpt-4o-mini",
              choices: [{ index: 0, delta: { content: "OpenAI!" }, finish_reason: null }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-openai-stream-1",
              object: "chat.completion.chunk",
              created: 1700000100,
              model: "gpt-4o-mini",
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({
              id: "chatcmpl-openai-stream-1",
              object: "chat.completion.chunk",
              created: 1700000100,
              model: "gpt-4o-mini",
              choices: [],
              usage: { prompt_tokens: 14, completion_tokens: 3, total_tokens: 17 },
            })}\n\n`,
          );
          res.end("data: [DONE]\n\n");
          return;
        }

        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: "chatcmpl-openai-json-1",
            object: "chat.completion",
            created: 1700000100,
            model: "gpt-4o-mini",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: "Hello from fake OpenAI!" },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 },
          }),
        );
      });
      cleanups.push(fakeOpenAi.close);

      const streamEvents: StreamCompletionEvent[] = [];
      let resolveStreamEvent!: () => void;
      const streamEventDone = new Promise<void>((resolve) => {
        resolveStreamEvent = resolve;
      });

      const gatewayUrl = await startLocalGateway({
        openaiBaseUrl: `${fakeOpenAi.baseUrl}/v1`,
        openaiApiKey: fakeOpenAiKey,
        onStreamComplete: (event) => {
          streamEvents.push(event);
          resolveStreamEvent();
        },
      });

      const { rawKey } = await issueKey("openai-adapter-key");
      const alias = await createAlias("openai-fast", "openai", "gpt-4o-mini");

      const client = new OpenAI({
        baseURL: `${gatewayUrl}/v1`,
        apiKey: rawKey,
        maxRetries: 0,
      });

      // 1. Non-streaming via OpenAI SDK
      const jsonCompletion = await client.chat.completions.create(
        {
          model: alias,
          messages: [
            { role: "system", content: "Be concise." },
            { role: "user", content: "Say hi" },
          ],
          temperature: 0.2,
          max_tokens: 64,
        },
        {
          headers: {
            "x-request-id": "req-openai-1",
            "x-mock-status": "500", // Must NOT be forwarded to OpenAI!
          },
        },
      );

      expect(jsonCompletion.id).toBe("chatcmpl-openai-json-1");
      expect(jsonCompletion.model).toBe("gpt-4o-mini");
      expect(jsonCompletion.choices[0]?.message.content).toBe("Hello from fake OpenAI!");
      expect(jsonCompletion.usage).toEqual({
        prompt_tokens: 12,
        completion_tokens: 5,
        total_tokens: 17,
      });

      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.headers.authorization).toBe(`Bearer ${fakeOpenAiKey}`);
      expect(recorded[0]?.headers["x-request-id"]).toBe("req-openai-1");
      expect(recorded[0]?.headers["x-mock-status"]).toBeUndefined();
      expect(recorded[0]?.body.model).toBe("gpt-4o-mini");
      expect(recorded[0]?.body.temperature).toBe(0.2);
      expect(recorded[0]?.body.max_tokens).toBe(64);

      // 2. Streaming via OpenAI SDK (verifies stream_options.include_usage=true injection)
      const stream = await client.chat.completions.create({
        model: alias,
        messages: [{ role: "user", content: "Stream hi" }],
        stream: true,
        stream_options: { include_usage: false },
      });

      const parts: string[] = [];
      let streamUsage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;
      for await (const chunk of stream) {
        if (chunk.choices[0]?.delta?.content) {
          parts.push(chunk.choices[0].delta.content);
        }
        if (chunk.usage) {
          streamUsage = chunk.usage;
        }
      }

      await streamEventDone;
      expect(parts.join("")).toBe("Hello OpenAI!");
      expect(streamUsage).toEqual({
        prompt_tokens: 14,
        completion_tokens: 3,
        total_tokens: 17,
      });

      expect(recorded).toHaveLength(2);
      expect(recorded[1]?.body.stream).toBe(true);
      expect(recorded[1]?.body.stream_options).toEqual({ include_usage: true });

      expect(streamEvents).toHaveLength(1);
      expect(streamEvents[0]?.provider).toBe("openai");
      expect(streamEvents[0]?.upstreamModel).toBe("gpt-4o-mini");
      expect(streamEvents[0]?.usage).toEqual({
        promptTokens: 14,
        completionTokens: 3,
        totalTokens: 17,
      });
    });
  });

  describe("Gemini adapter against local HTTP fake endpoint", () => {
    it("translates OpenAI messages and generation params into Gemini format and normalizes non-streaming responses", async () => {
      const recorded: RecordedRequest[] = [];
      const fakeGeminiKey = "AIza-fake-gemini-adapter-key-9999";

      const fakeGemini = await startHttpFakeServer(async (req, res) => {
        const body = await readJsonBody(req);
        recorded.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body,
        });

        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            responseId: "gem-resp-42",
            modelVersion: "gemini-2.5-flash",
            candidates: [
              {
                index: 0,
                content: {
                  role: "model",
                  parts: [
                    { text: "internal reasoning", thought: true },
                    { text: "Normalized Gemini answer" },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 25,
              candidatesTokenCount: 9,
              thoughtsTokenCount: 4,
              totalTokenCount: 38,
              cachedContentTokenCount: 10,
            },
          }),
        );
      });
      cleanups.push(fakeGemini.close);

      const gatewayUrl = await startLocalGateway({
        geminiBaseUrl: `${fakeGemini.baseUrl}/v1beta`,
        geminiApiKey: fakeGeminiKey,
      });

      const { rawKey } = await issueKey("gemini-json-key");
      const alias = await createAlias("gemini-fast", "gemini", "gemini-2.5-flash");

      const client = new OpenAI({
        baseURL: `${gatewayUrl}/v1`,
        apiKey: rawKey,
        maxRetries: 0,
      });

      const completion = await client.chat.completions.create({
        model: alias,
        messages: [
          { role: "system", content: "You are a concise assistant." },
          { role: "user", content: "First question" },
          { role: "assistant", content: "First answer" },
          {
            role: "user",
            content: [{ type: "text", text: "Second question" }],
          },
        ],
        temperature: 0.3,
        top_p: 0.9,
        max_tokens: 128,
        stop: ["END", "STOP"],
        seed: 7,
        presence_penalty: 0.1,
        frequency_penalty: 0.2,
        response_format: { type: "json_object" },
      });

      // Verify translated Gemini HTTP request
      expect(recorded).toHaveLength(1);
      expect(recorded[0]?.method).toBe("POST");
      expect(recorded[0]?.url).toBe("/v1beta/models/gemini-2.5-flash:generateContent");
      expect(recorded[0]?.headers["x-goog-api-key"]).toBe(fakeGeminiKey);
      expect(recorded[0]?.headers.authorization).toBeUndefined();

      expect(recorded[0]?.body.systemInstruction).toEqual({
        parts: [{ text: "You are a concise assistant." }],
      });
      expect(recorded[0]?.body.contents).toEqual([
        { role: "user", parts: [{ text: "First question" }] },
        { role: "model", parts: [{ text: "First answer" }] },
        { role: "user", parts: [{ text: "Second question" }] },
      ]);
      expect(recorded[0]?.body.generationConfig).toEqual({
        temperature: 0.3,
        topP: 0.9,
        maxOutputTokens: 128,
        stopSequences: ["END", "STOP"],
        seed: 7,
        presencePenalty: 0.1,
        frequencyPenalty: 0.2,
        responseMimeType: "application/json",
      });

      // Verify normalized OpenAI response
      expect(completion.id).toBe("chatcmpl-gem-resp-42");
      expect(completion.object).toBe("chat.completion");
      expect(completion.model).toBe("gemini-2.5-flash");
      expect(completion.choices).toHaveLength(1);
      expect(completion.choices[0]).toEqual({
        index: 0,
        message: {
          role: "assistant",
          content: "Normalized Gemini answer",
        },
        finish_reason: "stop",
      });
      expect(completion.usage).toEqual({
        prompt_tokens: 25,
        completion_tokens: 13,
        total_tokens: 38,
        prompt_tokens_details: {
          cached_tokens: 10,
        },
      });
    });

    it("normalizes Gemini SSE streams into incremental OpenAI SSE chunks, usage metadata, and [DONE]", async () => {
      const recorded: RecordedRequest[] = [];
      const fakeGeminiKey = "AIza-fake-gemini-stream-key";

      const fakeGemini = await startHttpFakeServer(async (req, res) => {
        const body = await readJsonBody(req);
        recorded.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body,
        });

        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream; charset=utf-8");

        const event1 = `data: ${JSON.stringify({
          responseId: "gem-stream-99",
          modelVersion: "gemini-2.5-pro",
          candidates: [
            {
              index: 0,
              content: { role: "model", parts: [{ text: "Hello 🚀" }] },
            },
          ],
          usageMetadata: {
            promptTokenCount: 18,
            candidatesTokenCount: 2,
            totalTokenCount: 20,
          },
        })}\n\n`;

        // Split the first frame across two writes (including multi-byte emoji UTF-8 boundary)
        const event1Bytes = Buffer.from(event1, "utf-8");
        const splitAt = event1Bytes.indexOf("🚀") + 2;
        res.write(event1Bytes.subarray(0, splitAt));
        await new Promise((r) => setTimeout(r, 25));
        res.write(event1Bytes.subarray(splitAt));

        await new Promise((r) => setTimeout(r, 80));

        res.write(
          `data: ${JSON.stringify({
            responseId: "gem-stream-99",
            modelVersion: "gemini-2.5-pro",
            candidates: [
              {
                index: 0,
                content: { role: "model", parts: [{ text: " from Gemini!" }] },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 18,
              candidatesTokenCount: 6,
              totalTokenCount: 24,
            },
          })}\n\n`,
        );

        // Gemini ends the stream without [DONE]
        res.end();
      });
      cleanups.push(fakeGemini.close);

      const streamEvents: StreamCompletionEvent[] = [];
      let resolveStreamEvent!: () => void;
      const streamEventDone = new Promise<void>((resolve) => {
        resolveStreamEvent = resolve;
      });

      const gatewayUrl = await startLocalGateway({
        geminiBaseUrl: `${fakeGemini.baseUrl}/v1beta`,
        geminiApiKey: fakeGeminiKey,
        onStreamComplete: (event) => {
          streamEvents.push(event);
          resolveStreamEvent();
        },
      });

      const { rawKey } = await issueKey("gemini-stream-key");
      const alias = await createAlias("gemini-pro", "gemini", "gemini-2.5-pro");

      // 1. Verify raw SSE incremental delivery & OpenAI SSE format
      const dispatchAt = performance.now();
      const rawRes = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
        },
        body: JSON.stringify({
          model: alias,
          messages: [{ role: "user", content: "Stream from Gemini" }],
          stream: true,
        }),
      });

      expect(rawRes.status).toBe(200);
      expect(rawRes.headers.get("content-type")).toContain("text/event-stream");

      const reader = rawRes.body!.getReader();
      const decoder = new TextDecoder("utf-8");
      let sseBuffer = "";
      const arrivals: Array<{ elapsedMs: number; data: string }> = [];

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        sseBuffer += decoder.decode(value, { stream: true });
        let sep = sseBuffer.indexOf("\n\n");
        while (sep !== -1) {
          const frame = sseBuffer.slice(0, sep);
          sseBuffer = sseBuffer.slice(sep + 2);
          for (const line of frame.split("\n")) {
            if (line.startsWith("data:")) {
              arrivals.push({
                elapsedMs: performance.now() - dispatchAt,
                data: line.slice(5).trim(),
              });
            }
          }
          sep = sseBuffer.indexOf("\n\n");
        }
      }

      await streamEventDone;

      expect(recorded[0]?.url).toBe("/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse");
      expect(recorded[0]?.headers["x-goog-api-key"]).toBe(fakeGeminiKey);

      expect(arrivals.at(-1)?.data).toBe("[DONE]");
      expect(arrivals.length).toBeGreaterThanOrEqual(5);
      // First chunk arrived incrementally before the final chunk
      expect(arrivals.at(-1)!.elapsedMs - arrivals[0]!.elapsedMs).toBeGreaterThanOrEqual(60);

      const chunks = arrivals
        .slice(0, -1)
        .map(
          (a) =>
            JSON.parse(a.data) as {
              id: string;
              object: string;
              model: string;
              choices: Array<{
                index: number;
                delta: { role?: string; content?: string };
                finish_reason: string | null;
              }>;
              usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
            },
        );

      expect(chunks.every((c) => c.object === "chat.completion.chunk")).toBe(true);
      expect(chunks.every((c) => c.id === "chatcmpl-gem-stream-99")).toBe(true);
      expect(chunks.every((c) => c.model === "gemini-2.5-pro")).toBe(true);
      expect(chunks[0]?.choices[0]?.delta.role).toBe("assistant");
      expect(chunks.flatMap((c) => c.choices).map((ch) => ch.delta.content ?? "").join("")).toBe(
        "Hello 🚀 from Gemini!",
      );
      expect(chunks.some((c) => c.choices[0]?.finish_reason === "stop")).toBe(true);
      expect(chunks.at(-1)?.choices).toEqual([]);
      expect(chunks.at(-1)?.usage).toEqual({
        prompt_tokens: 18,
        completion_tokens: 6,
        total_tokens: 24,
      });

      expect(streamEvents[0]?.provider).toBe("gemini");
      expect(streamEvents[0]?.sawDone).toBe(true);
      expect(streamEvents[0]?.usage).toEqual({
        promptTokens: 18,
        completionTokens: 6,
        totalTokens: 24,
      });

      // 2. Verify official OpenAI SDK consumes the normalized Gemini stream seamlessly
      const client = new OpenAI({
        baseURL: `${gatewayUrl}/v1`,
        apiKey: rawKey,
        maxRetries: 0,
      });

      const sdkStream = await client.chat.completions.create({
        model: alias,
        messages: [{ role: "user", content: "Stream via SDK" }],
        stream: true,
      });

      let sdkText = "";
      let sdkUsage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;
      for await (const chunk of sdkStream) {
        sdkText += chunk.choices[0]?.delta?.content ?? "";
        if (chunk.usage) sdkUsage = chunk.usage;
      }

      expect(sdkText).toBe("Hello 🚀 from Gemini!");
      expect(sdkUsage).toEqual({
        prompt_tokens: 18,
        completion_tokens: 6,
        total_tokens: 24,
      });
    });

    it("translates OpenAI tool definitions and normalizes Gemini functionCall responses", async () => {
      const recorded: RecordedRequest[] = [];

      const fakeGemini = await startHttpFakeServer(async (req, res) => {
        recorded.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: await readJsonBody(req),
        });

        res.statusCode = 200;
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            responseId: "gem-tool-1",
            modelVersion: "gemini-2.5-flash",
            candidates: [
              {
                index: 0,
                content: {
                  role: "model",
                  parts: [
                    {
                      functionCall: {
                        name: "get_weather",
                        args: { city: "Tokyo" },
                      },
                    },
                  ],
                },
                finishReason: "STOP",
              },
            ],
            usageMetadata: {
              promptTokenCount: 20,
              candidatesTokenCount: 8,
              totalTokenCount: 28,
            },
          }),
        );
      });
      cleanups.push(fakeGemini.close);

      const gatewayUrl = await startLocalGateway({
        geminiBaseUrl: `${fakeGemini.baseUrl}/v1beta`,
        geminiApiKey: "AIza-tools-key",
      });
      const { rawKey } = await issueKey("gemini-tools-key");
      const alias = await createAlias("gemini-tools", "gemini", "gemini-2.5-flash");

      const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
        },
        body: JSON.stringify({
          model: alias,
          messages: [{ role: "user", content: "What is the weather in Tokyo?" }],
          tools: [
            {
              type: "function",
              function: {
                name: "get_weather",
                description: "Fetch weather for a city",
                parameters: {
                  type: "object",
                  properties: { city: { type: "string" } },
                  required: ["city"],
                },
              },
            },
          ],
          tool_choice: "auto",
        }),
      });

      expect(res.status).toBe(200);
      expect(recorded[0]?.body.tools).toEqual([
        {
          functionDeclarations: [
            {
              name: "get_weather",
              description: "Fetch weather for a city",
              parameters: {
                type: "object",
                properties: { city: { type: "string" } },
                required: ["city"],
              },
            },
          ],
        },
      ]);
      expect(recorded[0]?.body.toolConfig).toEqual({
        functionCallingConfig: { mode: "AUTO" },
      });

      const body = (await res.json()) as {
        choices: Array<{
          finish_reason: string;
          message: {
            role: string;
            content: string | null;
            tool_calls?: Array<{
              id: string;
              type: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
      };

      expect(body.choices[0]?.finish_reason).toBe("tool_calls");
      expect(body.choices[0]?.message.content).toBeNull();
      expect(body.choices[0]?.message.tool_calls?.[0]?.function).toEqual({
        name: "get_weather",
        arguments: JSON.stringify({ city: "Tokyo" }),
      });
    });
  });

  describe("Consistent upstream error normalization across OpenAI and Gemini", () => {
    it("surfaces 429, 5xx, timeouts, and network failures in a uniform shape through the gateway and adapter contract", async () => {
      let nextMode: "429" | "500" | "503-array" | "timeout" = "429";
      const secretOpenAiKey = "sk-secret-err-test-openai";
      const secretGeminiKey = "AIza-secret-err-test-gemini";

      const fakeOpenAi = await startHttpFakeServer(async (_req, res) => {
        if (nextMode === "429") {
          res.statusCode = 429;
          res.setHeader("content-type", "application/json");
          res.setHeader("retry-after", "4");
          res.end(
            JSON.stringify({
              error: {
                message: `Rate limit reached for key ${secretOpenAiKey}`,
                type: "rate_limit_error",
                code: "rate_limit_exceeded",
              },
            }),
          );
          return;
        }
        if (nextMode === "500") {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              error: {
                message: "OpenAI internal failure",
                type: "server_error",
                code: "internal_error",
              },
            }),
          );
          return;
        }
        if (nextMode === "timeout") {
          await new Promise((r) => setTimeout(r, 300));
          res.statusCode = 200;
          res.end("{}");
        }
      });
      cleanups.push(fakeOpenAi.close);

      const fakeGemini = await startHttpFakeServer(async (_req, res) => {
        if (nextMode === "429") {
          res.statusCode = 429;
          res.setHeader("content-type", "application/json");
          res.setHeader("retry-after", "6");
          res.end(
            JSON.stringify({
              error: {
                code: 429,
                message: `Quota exceeded for ${secretGeminiKey}`,
                status: "RESOURCE_EXHAUSTED",
              },
            }),
          );
          return;
        }
        if (nextMode === "500") {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify({
              error: {
                code: 500,
                message: "Gemini internal failure",
                status: "INTERNAL",
              },
            }),
          );
          return;
        }
        if (nextMode === "503-array") {
          res.statusCode = 503;
          res.setHeader("content-type", "application/json");
          res.end(
            JSON.stringify([
              {
                error: {
                  code: 503,
                  message: "Model overloaded",
                  status: "UNAVAILABLE",
                },
              },
            ]),
          );
          return;
        }
        if (nextMode === "timeout") {
          await new Promise((r) => setTimeout(r, 300));
          res.statusCode = 200;
          res.end("{}");
        }
      });
      cleanups.push(fakeGemini.close);

      const gatewayUrl = await startLocalGateway({
        openaiBaseUrl: `${fakeOpenAi.baseUrl}/v1`,
        geminiBaseUrl: `${fakeGemini.baseUrl}/v1beta`,
        openaiApiKey: secretOpenAiKey,
        geminiApiKey: secretGeminiKey,
        upstreamTimeoutMs: 120,
      });

      const { rawKey } = await issueKey("error-normalization-key");
      const openaiAlias = await createAlias("err-openai", "openai", "gpt-4o-mini");
      const geminiAlias = await createAlias("err-gemini", "gemini", "gemini-2.5-flash");

      const sendChat = (model: string) =>
        fetch(`${gatewayUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${rawKey}`,
          },
          body: JSON.stringify({
            model,
            messages: [{ role: "user", content: "Trigger error" }],
          }),
        });

      // 1. HTTP 429 across both providers (and verify secrets are redacted)
      nextMode = "429";
      const [oai429, gem429] = await Promise.all([sendChat(openaiAlias), sendChat(geminiAlias)]);
      expect(oai429.status).toBe(429);
      expect(oai429.headers.get("retry-after")).toBe("4");
      const oai429Body = (await oai429.json()) as { error: { type: string; message: string } };
      expect(oai429Body.error.type).toBe("rate_limit_error");
      expect(oai429Body.error.message).not.toContain(secretOpenAiKey);

      expect(gem429.status).toBe(429);
      expect(gem429.headers.get("retry-after")).toBe("6");
      const gem429Body = (await gem429.json()) as {
        error: { type: string; code: string; message: string };
      };
      expect(gem429Body.error.type).toBe("rate_limit_error");
      expect(gem429Body.error.code).toBe("resource_exhausted");
      expect(gem429Body.error.message).not.toContain(secretGeminiKey);

      // 2. HTTP 5xx across both providers
      nextMode = "500";
      const [oai500, gem500] = await Promise.all([sendChat(openaiAlias), sendChat(geminiAlias)]);
      expect(oai500.status).toBe(500);
      expect(((await oai500.json()) as { error: { type: string } }).error.type).toBe("server_error");
      expect(gem500.status).toBe(500);
      expect(((await gem500.json()) as { error: { type: string } }).error.type).toBe("server_error");

      nextMode = "503-array";
      const gem503 = await sendChat(geminiAlias);
      expect(gem503.status).toBe(503);
      const gem503Body = (await gem503.json()) as { error: { type: string; code: string } };
      expect(gem503Body.error.type).toBe("server_error");
      expect(gem503Body.error.code).toBe("unavailable");

      // 3. Timeouts -> 504 upstream_timeout
      nextMode = "timeout";
      const [oaiTimeout, gemTimeout] = await Promise.all([
        sendChat(openaiAlias),
        sendChat(geminiAlias),
      ]);
      expect(oaiTimeout.status).toBe(504);
      expect(((await oaiTimeout.json()) as { error: { code: string } }).error.code).toBe(
        "upstream_timeout",
      );
      expect(gemTimeout.status).toBe(504);
      expect(((await gemTimeout.json()) as { error: { code: string } }).error.code).toBe(
        "upstream_timeout",
      );

      // 4. Network failures -> 502 upstream_unreachable
      const deadPortUrl = await getUnusedPortUrl();
      const deadGatewayUrl = await startLocalGateway({
        openaiBaseUrl: `${deadPortUrl}/v1`,
        geminiBaseUrl: `${deadPortUrl}/v1beta`,
        openaiApiKey: secretOpenAiKey,
        geminiApiKey: secretGeminiKey,
      });

      const [oaiNet, gemNet] = await Promise.all([
        fetch(`${deadGatewayUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${rawKey}`,
          },
          body: JSON.stringify({
            model: openaiAlias,
            messages: [{ role: "user", content: "Net fail" }],
          }),
        }),
        fetch(`${deadGatewayUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${rawKey}`,
          },
          body: JSON.stringify({
            model: geminiAlias,
            messages: [{ role: "user", content: "Net fail" }],
          }),
        }),
      ]);

      expect(oaiNet.status).toBe(502);
      expect(((await oaiNet.json()) as { error: { code: string } }).error.code).toBe(
        "upstream_unreachable",
      );
      expect(gemNet.status).toBe(502);
      expect(((await gemNet.json()) as { error: { code: string } }).error.code).toBe(
        "upstream_unreachable",
      );

      // 5. Verify the unified ProviderAdapterError shape directly for failover & circuit breaker consumers
      const registry = createProviderRegistry({
        config: {
          ...loadConfig(),
          openaiBaseUrl: `${fakeOpenAi.baseUrl}/v1`,
          geminiBaseUrl: `${fakeGemini.baseUrl}/v1beta`,
          openaiApiKey: secretOpenAiKey,
          geminiApiKey: secretGeminiKey,
        },
      });

      const captureAdapterError = async (providerName: "openai" | "gemini") => {
        const adapter = registry.get(providerName)!;
        try {
          await adapter.chatCompletion({
            targetModel: providerName === "openai" ? "gpt-4o-mini" : "gemini-2.5-flash",
            body: {
              model: providerName,
              messages: [{ role: "user", content: "Error check" }],
            },
            stream: false,
            passthroughHeaders: new Headers(),
            signal: AbortSignal.timeout(80),
          });
          throw new Error("Expected adapter to throw");
        } catch (err) {
          expect(err).toBeInstanceOf(ProviderAdapterError);
          return err as ProviderAdapterError;
        }
      };

      nextMode = "429";
      for (const p of ["openai", "gemini"] as const) {
        const err = await captureAdapterError(p);
        expect(err.provider).toBe(p);
        expect(err.status).toBe(429);
        expect(err.reason).toBe("rate_limit");
        expect(err.retryable).toBe(true);
        expect(err.retryAfter).toBeDefined();
      }

      nextMode = "500";
      for (const p of ["openai", "gemini"] as const) {
        const err = await captureAdapterError(p);
        expect(err.provider).toBe(p);
        expect(err.status).toBe(500);
        expect(err.reason).toBe("server_error");
        expect(err.retryable).toBe(true);
      }

      nextMode = "timeout";
      for (const p of ["openai", "gemini"] as const) {
        const err = await captureAdapterError(p);
        expect(err.provider).toBe(p);
        expect(err.status).toBe(504);
        expect(err.reason).toBe("timeout");
        expect(err.retryable).toBe(true);
      }

      const deadRegistry = createProviderRegistry({
        config: {
          ...loadConfig(),
          openaiBaseUrl: `${deadPortUrl}/v1`,
          geminiBaseUrl: `${deadPortUrl}/v1beta`,
          openaiApiKey: secretOpenAiKey,
          geminiApiKey: secretGeminiKey,
        },
      });
      for (const p of ["openai", "gemini"] as const) {
        await expect(
          deadRegistry.get(p)!.chatCompletion({
            targetModel: "test-model",
            body: { model: p, messages: [{ role: "user", content: "Ping" }] },
            stream: false,
            passthroughHeaders: new Headers(),
          }),
        ).rejects.toMatchObject({
          provider: p,
          status: 502,
          reason: "network_error",
          retryable: true,
        });
      }
    });

    it("returns 503 provider_not_configured when API keys are absent and 501 for unsupported providers", async () => {
      const gatewayUrl = await startLocalGateway({
        openaiApiKey: undefined,
        geminiApiKey: undefined,
      });

      const { rawKey } = await issueKey("unconfigured-provider-key");
      const openaiAlias = await createAlias("unconf-openai", "openai", "gpt-4o-mini");
      const geminiAlias = await createAlias("unconf-gemini", "gemini", "gemini-2.5-flash");
      const unknownAlias = await createAlias("unconf-anthropic", "anthropic", "claude-3-5-sonnet");

      for (const alias of [openaiAlias, geminiAlias]) {
        const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${rawKey}`,
          },
          body: JSON.stringify({
            model: alias,
            messages: [{ role: "user", content: "No API key" }],
          }),
        });
        expect(res.status).toBe(503);
        const body = (await res.json()) as { error: { code: string; type: string } };
        expect(body.error.code).toBe("provider_not_configured");
        expect(body.error.type).toBe("server_error");
      }

      const unsupportedRes = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
        },
        body: JSON.stringify({
          model: unknownAlias,
          messages: [{ role: "user", content: "Unsupported provider" }],
        }),
      });
      expect(unsupportedRes.status).toBe(501);
      const unsupportedBody = (await unsupportedRes.json()) as {
        error: { code: string; type: string };
      };
      expect(unsupportedBody.error.code).toBe("provider_not_supported");
      expect(unsupportedBody.error.type).toBe("not_implemented_error");
    });
  });
});

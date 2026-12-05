import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { serve } from "@hono/node-server";
import { inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import { createVirtualKeyRecord } from "../../apps/gateway/src/auth/virtual-keys.js";
import { loadConfig, type GatewayConfig } from "../../apps/gateway/src/config.js";
import {
  createDb,
  createPostgresPool,
  modelAliases,
  virtualKeys,
  type AliasTarget,
} from "../../apps/gateway/src/db.js";
import type {
  ModelPricing,
  RateLimitReconciliationResult,
} from "../../apps/gateway/src/ratelimit/index.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";
import type { CircuitStateChangeEvent } from "../../apps/gateway/src/resilience/index.js";
import type { StreamCompletionEvent } from "../../apps/gateway/src/routes/chat.js";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";
const MOCK_LLM_URL = process.env.MOCK_LLM_BASE_URL ?? "http://localhost:4000";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5435/llm_gateway";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6380";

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
        res.destroy();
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

async function readSseBodyText(response: Response): Promise<string> {
  if (!response.body) {
    throw new Error("Expected SSE response body");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = "";
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    output += decoder.decode(value, { stream: true });
  }
  output += decoder.decode();
  return output;
}

describe("Multi-Provider Failover, TTFT Timeout & Circuit Breaker", () => {
  const pool = createPostgresPool(DATABASE_URL);
  const db = createDb(pool);
  const sharedRedis = createRedisClient(REDIS_URL);
  const createdKeyIds: string[] = [];
  const createdAliases: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  async function issueKey(
    name: string,
    limits?: {
      rpmLimit?: number | null;
      tpmLimit?: number | null;
      usdBudgetLimit?: string | number | null;
    },
  ) {
    const created = await createVirtualKeyRecord(db, {
      name: `${name}-${randomUUID().slice(0, 8)}`,
      ...limits,
    });
    createdKeyIds.push(created.record.id);
    return created;
  }

  async function createAlias(
    prefix: string,
    targets: AliasTarget[],
    ttftTimeoutMs = 5000,
  ): Promise<string> {
    const alias = `${prefix}-${randomUUID().slice(0, 8)}`;
    createdAliases.push(alias);
    await db.insert(modelAliases).values({
      alias,
      targets,
      ttftTimeoutMs,
      isActive: true,
    });
    return alias;
  }

  async function startLocalGateway(
    overrides: Partial<GatewayConfig> & {
      fetchImpl?: typeof fetch;
      pricingOverrides?: Record<string, ModelPricing>;
      onStreamComplete?: (event: StreamCompletionEvent) => void | Promise<void>;
      onRateLimitReconcile?: (event: RateLimitReconciliationResult) => void | Promise<void>;
      onCircuitStateChange?: (event: CircuitStateChangeEvent) => void;
    } = {},
  ): Promise<string> {
    const {
      fetchImpl,
      pricingOverrides,
      onStreamComplete,
      onRateLimitReconcile,
      onCircuitStateChange,
      ...configOverrides
    } = overrides;
    const config: GatewayConfig = {
      ...loadConfig(),
      ...configOverrides,
    };
    const redis = createRedisClient(REDIS_URL);
    const app = createGatewayApp({
      config,
      postgres: pool,
      redis,
      db,
      fetchImpl,
      pricingOverrides,
      onStreamComplete,
      onRateLimitReconcile,
      onCircuitStateChange,
    });

    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    cleanups.push(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      await redis.quit();
    });

    await new Promise<void>((resolve) => {
      server.once("listening", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address for gateway server");
    }
    return `http://127.0.0.1:${address.port}`;
  }

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }
    if (createdAliases.length > 0) {
      await db.delete(modelAliases).where(inArray(modelAliases.alias, createdAliases));
    }
    if (createdKeyIds.length > 0) {
      for (const id of createdKeyIds) {
        await sharedRedis.del(`gw:rl:rpm:${id}`, `gw:rl:tpm:${id}`, `gw:rl:usd:${id}`);
      }
      await db.delete(virtualKeys).where(inArray(virtualKeys.id, createdKeyIds));
    }
    await sharedRedis.quit();
    await pool.end();
  });

  it("fails over automatically on Mock LLM 429 and 500 headers for both JSON and SSE requests", async () => {
    const gatewayUrl = await startLocalGateway({
      // Point OpenAI adapter at Mock LLM's /v1/chat/completions; OpenAI adapter strips x-mock-* headers,
      // while Mock adapter forwards x-mock-* headers, letting Mock LLM error on primary and succeed on fallback.
      openaiBaseUrl: `${MOCK_LLM_URL}/v1`,
      openaiApiKey: "sk-mock-openai-fallback",
    });
    const { rawKey } = await issueKey("failover-429-500");
    const alias = await createAlias("chain-mock-openai", [
      { provider: "mock", model: "mock-primary" },
      { provider: "openai", model: "mock-fallback" },
    ]);

    // 1. Primary returns 429 -> fallback succeeds (non-streaming)
    const res429 = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
        "x-mock-status": "429",
        "x-mock-retry-after": "2",
      },
      body: JSON.stringify({
        model: alias,
        messages: [{ role: "user", content: "Fallback on 429 please" }],
      }),
    });

    expect(res429.status).toBe(200);
    expect(res429.headers.get("x-gateway-provider")).toBe("openai");
    expect(res429.headers.get("x-gateway-fallback-count")).toBe("1");
    const body429 = (await res429.json()) as {
      model: string;
      choices: Array<{ message: { content: string } }>;
    };
    expect(body429.model).toBe("mock-fallback");
    expect(body429.choices[0]?.message.content.length).toBeGreaterThan(0);

    // 2. Primary returns 500 -> fallback succeeds (streaming SSE)
    const res500Stream = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
        "x-mock-status": "500",
      },
      body: JSON.stringify({
        model: alias,
        stream: true,
        messages: [{ role: "user", content: "Stream fallback on 500" }],
      }),
    });

    expect(res500Stream.status).toBe(200);
    expect(res500Stream.headers.get("x-gateway-provider")).toBe("openai");
    expect(res500Stream.headers.get("x-gateway-fallback-count")).toBe("1");
    const sseText = await readSseBodyText(res500Stream);
    expect(sseText).toContain("mock-fallback");
    expect(sseText).toContain("data: [DONE]");
  });

  it("fails over across a 3-provider chain and handles unreachable network errors", async () => {
    const unreachableUrl = await getUnusedPortUrl();
    const geminiFake = await startHttpFakeServer((_req, res) => {
      res.statusCode = 503;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: { code: 503, message: "Gemini temporarily overloaded", status: "UNAVAILABLE" },
        }),
      );
    });
    cleanups.push(geminiFake.close);

    const gatewayUrl = await startLocalGateway({
      openaiBaseUrl: unreachableUrl,
      openaiApiKey: "sk-unreachable",
      geminiBaseUrl: geminiFake.baseUrl,
      geminiApiKey: "gm-overloaded",
    });

    const { rawKey } = await issueKey("failover-3hop");
    const alias = await createAlias("chain-3hop", [
      { provider: "openai", model: "gpt-4o" },
      { provider: "gemini", model: "gemini-2.5-flash" },
      { provider: "mock", model: "mock-survivor" },
    ]);

    const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: alias,
        messages: [{ role: "user", content: "Reach the third provider" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("mock");
    expect(res.headers.get("x-gateway-fallback-count")).toBe("2");
    const payload = (await res.json()) as { model: string };
    expect(payload.model).toBe("mock-survivor");
  });

  it("fails over on TTFT timeout before the first SSE byte, while allowing healthy slow streams after first byte", async () => {
    const streamEvents: StreamCompletionEvent[] = [];
    const gatewayUrl = await startLocalGateway({
      openaiBaseUrl: `${MOCK_LLM_URL}/v1`,
      openaiApiKey: "sk-mock-openai-ttft",
      upstreamTimeoutMs: 5000,
      onStreamComplete: (ev) => {
        streamEvents.push(ev);
      },
    });
    const { rawKey } = await issueKey("ttft-timeout");
    const alias = await createAlias(
      "ttft-chain",
      [
        { provider: "mock", model: "mock-slow-primary" },
        { provider: "openai", model: "mock-fast-fallback" },
      ],
      200, // 200ms TTFT timeout threshold
    );

    // 1. Streaming TTFT timeout (x-mock-ttft-ms=1500 > 200ms) -> fails over to openai well before 1500ms
    const startedAt = performance.now();
    const ttftStreamRes = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
        "x-mock-ttft-ms": "1500",
      },
      body: JSON.stringify({
        model: alias,
        stream: true,
        messages: [{ role: "user", content: "Slow first token triggers TTFT failover" }],
      }),
    });
    const ttftStreamBody = await readSseBodyText(ttftStreamRes);
    const elapsedMs = performance.now() - startedAt;

    expect(ttftStreamRes.status).toBe(200);
    expect(ttftStreamRes.headers.get("x-gateway-provider")).toBe("openai");
    expect(ttftStreamRes.headers.get("x-gateway-fallback-count")).toBe("1");
    expect(ttftStreamBody).toContain("mock-fast-fallback");
    expect(ttftStreamBody).toContain("data: [DONE]");
    expect(elapsedMs).toBeLessThan(1100);

    // 2. Non-streaming TTFT timeout (x-mock-ttft-ms=1500 > 200ms) -> fails over to openai
    const ttftJsonRes = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
        "x-mock-ttft-ms": "1500",
      },
      body: JSON.stringify({
        model: alias,
        stream: false,
        messages: [{ role: "user", content: "Slow JSON triggers TTFT failover" }],
      }),
    });
    expect(ttftJsonRes.status).toBe(200);
    expect(ttftJsonRes.headers.get("x-gateway-provider")).toBe("openai");
    expect(ttftJsonRes.headers.get("x-gateway-fallback-count")).toBe("1");

    // 3. Healthy slow stream: TTFT is 20ms (< 200ms), chunk delay is 70ms across ~6 chunks (> 200ms total),
    // must NOT be killed by TTFT timer or fail over once first byte arrives!
    const healthySlowRes = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
        "x-mock-ttft-ms": "20",
        "x-mock-chunk-delay-ms": "70",
      },
      body: JSON.stringify({
        model: alias,
        stream: true,
        messages: [{ role: "user", content: "Fast first token then slow multi chunk stream" }],
      }),
    });
    const slowBody = await readSseBodyText(healthySlowRes);

    expect(healthySlowRes.status).toBe(200);
    expect(healthySlowRes.headers.get("x-gateway-provider")).toBe("mock");
    expect(healthySlowRes.headers.get("x-gateway-fallback-count")).toBe("0");
    expect(slowBody).toContain("mock-slow-primary");
    expect(slowBody).toContain("data: [DONE]");

    const lastEvent = streamEvents.at(-1);
    expect(lastEvent?.provider).toBe("mock");
    expect(lastEvent?.fallbackCount).toBe(0);
    expect(lastEvent?.completed).toBe(true);
  });

  it("never fails over mid-stream once the first SSE token chunk has been sent to the client", async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const crashingPrimary = await startHttpFakeServer((_req, res) => {
      primaryCalls += 1;
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream; charset=utf-8");
      res.flushHeaders();
      res.write(
        `data: ${JSON.stringify({
          id: "chatcmpl-partial",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "gpt-4o",
          choices: [{ index: 0, delta: { role: "assistant", content: "First token" }, finish_reason: null }],
        })}\n\n`,
      );
      setTimeout(() => {
        // Abruptly destroy TCP socket mid-stream without sending [DONE]
        res.destroy();
      }, 30);
    });
    cleanups.push(crashingPrimary.close);

    const healthyFallback = await startHttpFakeServer((_req, res) => {
      fallbackCalls += 1;
      res.statusCode = 200;
      res.setHeader("content-type", "text/event-stream; charset=utf-8");
      res.end(
        `data: ${JSON.stringify({
          id: "chatcmpl-fallback",
          object: "chat.completion.chunk",
          created: 1700000000,
          model: "fallback",
          choices: [{ index: 0, delta: { content: "Should never run" }, finish_reason: "stop" }],
        })}\n\ndata: [DONE]\n\n`,
      );
    });
    cleanups.push(healthyFallback.close);

    const streamEvents: StreamCompletionEvent[] = [];
    const gatewayUrl = await startLocalGateway({
      openaiBaseUrl: crashingPrimary.baseUrl,
      openaiApiKey: "sk-primary-crash",
      mockLlmBaseUrl: healthyFallback.baseUrl,
      onStreamComplete: (ev) => {
        streamEvents.push(ev);
      },
    });
    const { rawKey } = await issueKey("no-midstream-failover");
    const alias = await createAlias("no-midstream", [
      { provider: "openai", model: "gpt-4o" },
      { provider: "mock", model: "mock-unused" },
    ]);

    const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: alias,
        stream: true,
        messages: [{ role: "user", content: "Abort mid stream" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("openai");

    let collected = "";
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        collected += decoder.decode(value, { stream: true });
      }
    } catch {
      // Aborted TCP stream throws on subsequent read after first chunk; chunk already captured in `collected`.
    }

    await new Promise((r) => setTimeout(r, 80));
    expect(primaryCalls).toBe(1);
    expect(fallbackCalls).toBe(0);
    expect(collected).toContain("First token");
    expect(collected).not.toContain("Should never run");
    expect(streamEvents[0]?.provider).toBe("openai");
    expect(streamEvents[0]?.completed).toBe(false);
  });

  it("does not fail over or trip the circuit breaker on non-retryable 400 client errors", async () => {
    let primaryCalls = 0;
    let fallbackCalls = 0;

    const badRequestPrimary = await startHttpFakeServer((_req, res) => {
      primaryCalls += 1;
      res.statusCode = 400;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            message: "Invalid parameter temperature",
            type: "invalid_request_error",
            code: "invalid_value",
          },
        }),
      );
    });
    cleanups.push(badRequestPrimary.close);

    const healthyFallback = await startHttpFakeServer((_req, res) => {
      fallbackCalls += 1;
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ id: "unused", object: "chat.completion", choices: [] }));
    });
    cleanups.push(healthyFallback.close);

    const transitions: CircuitStateChangeEvent[] = [];
    const gatewayUrl = await startLocalGateway({
      openaiBaseUrl: badRequestPrimary.baseUrl,
      openaiApiKey: "sk-400",
      mockLlmBaseUrl: healthyFallback.baseUrl,
      circuitBreakerMinimumRequests: 2,
      circuitBreakerConsecutiveFailureThreshold: 2,
      onCircuitStateChange: (ev) => transitions.push(ev),
    });

    const { rawKey } = await issueKey("no-400-failover");
    const alias = await createAlias("no-400", [
      { provider: "openai", model: "gpt-4o" },
      { provider: "mock", model: "mock-unused" },
    ]);

    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: alias,
          messages: [{ role: "user", content: "bad request" }],
        }),
      });
      expect(res.status).toBe(400);
    }

    expect(primaryCalls).toBe(3);
    expect(fallbackCalls).toBe(0);
    expect(transitions).toHaveLength(0);
  });

  it("trips provider circuit breaker Open on threshold failures, bypasses unhealthy primary, probes in Half-Open, and recovers to Closed", async () => {
    let mockRequestCount = 0;

    // Lightweight counting proxy in front of MOCK_LLM_URL for the `mock` adapter
    // so we verify exact upstream calls hitting `mock` vs `openai` fallback.
    const mockProxy = await startHttpFakeServer(async (req, res) => {
      mockRequestCount += 1;
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const forwardHeaders: Record<string, string> = {
        "content-type": "application/json",
      };
      for (const [k, v] of Object.entries(req.headers)) {
        if ((k.startsWith("x-mock-") || k === "x-request-id") && typeof v === "string") {
          forwardHeaders[k] = v;
        }
      }
      const upstream = await fetch(`${MOCK_LLM_URL}/v1/chat/completions`, {
        method: "POST",
        headers: forwardHeaders,
        body: Buffer.concat(chunks),
      });
      res.statusCode = upstream.status;
      upstream.headers.forEach((value, key) => {
        if (key !== "transfer-encoding" && key !== "content-length") {
          res.setHeader(key, value);
        }
      });
      const text = await upstream.text();
      res.end(text);
    });
    cleanups.push(mockProxy.close);

    const transitions: CircuitStateChangeEvent[] = [];
    const gatewayUrl = await startLocalGateway({
      mockLlmBaseUrl: mockProxy.baseUrl,
      openaiBaseUrl: `${MOCK_LLM_URL}/v1`,
      openaiApiKey: "sk-fallback-key",
      circuitBreakerWindowMs: 10_000,
      circuitBreakerMinimumRequests: 3,
      circuitBreakerFailureRateThreshold: 0.5,
      circuitBreakerConsecutiveFailureThreshold: 3,
      circuitBreakerCooldownMs: 250,
      circuitBreakerHalfOpenMaxProbes: 1,
      circuitBreakerHalfOpenSuccessThreshold: 1,
      onCircuitStateChange: (ev) => transitions.push(ev),
    });

    const { rawKey } = await issueKey("circuit-lifecycle");
    const chainAlias = await createAlias(
      "cb-chain",
      [
        { provider: "mock", model: "mock-primary" },
        { provider: "openai", model: "mock-fallback" },
      ],
      180,
    );
    const primaryOnlyAlias = await createAlias("cb-primary-only", [
      { provider: "mock", model: "mock-primary" },
    ]);

    const sendChat = (alias: string, extraHeaders: Record<string, string> = {}) =>
      fetch(`${gatewayUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${rawKey}`,
          "content-type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify({
          model: alias,
          messages: [{ role: "user", content: "Circuit breaker test" }],
        }),
      });

    // 1. Trigger 3 failures on `mock` (500, 429, TTFT timeout) -> each fails over to `openai` and trips circuit Open
    const r1 = await sendChat(chainAlias, { "x-mock-status": "500" });
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-gateway-provider")).toBe("openai");

    const r2 = await sendChat(chainAlias, { "x-mock-status": "429" });
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-gateway-provider")).toBe("openai");

    const r3 = await sendChat(chainAlias, { "x-mock-ttft-ms": "1200" });
    expect(r3.status).toBe(200);
    expect(r3.headers.get("x-gateway-provider")).toBe("openai");

    expect(mockRequestCount).toBe(3);
    expect(transitions.map((t) => `${t.provider}:${t.from}->${t.to}`)).toEqual([
      "mock:closed->open",
    ]);

    // 2. While `mock` circuit is Open:
    //    - chainAlias bypasses `mock` immediately (0 upstream requests to mockProxy!) and routes straight to `openai`
    //    - primaryOnlyAlias returns 503 circuit_open with Retry-After immediately (0 upstream requests!)
    const bypassed = await sendChat(chainAlias);
    expect(bypassed.status).toBe(200);
    expect(bypassed.headers.get("x-gateway-provider")).toBe("openai");
    expect(bypassed.headers.get("x-gateway-fallback-count")).toBe("1");

    const openReject = await sendChat(primaryOnlyAlias);
    expect(openReject.status).toBe(503);
    expect(openReject.headers.get("retry-after")).toBeTruthy();
    const openErrorBody = (await openReject.json()) as { error: { code: string } };
    expect(openErrorBody.error.code).toBe("circuit_open");

    expect(mockRequestCount).toBe(3);

    // 3. Wait for cooldownMs (250ms) -> Half-Open. Send a failing probe -> re-opens circuit!
    await new Promise((r) => setTimeout(r, 300));
    const failedProbe = await sendChat(chainAlias, { "x-mock-status": "500" });
    expect(failedProbe.status).toBe(200);
    expect(failedProbe.headers.get("x-gateway-provider")).toBe("openai");
    expect(mockRequestCount).toBe(4);

    // Immediately verify circuit re-opened and bypassed next request
    const bypassedAgain = await sendChat(chainAlias);
    expect(bypassedAgain.status).toBe(200);
    expect(bypassedAgain.headers.get("x-gateway-provider")).toBe("openai");
    expect(mockRequestCount).toBe(4);

    // 4. Wait for cooldownMs again -> Half-Open. Send healthy probe -> succeeds on `mock` and closes circuit!
    await new Promise((r) => setTimeout(r, 300));
    const recoveryProbe = await sendChat(chainAlias);
    expect(recoveryProbe.status).toBe(200);
    expect(recoveryProbe.headers.get("x-gateway-provider")).toBe("mock");
    expect(recoveryProbe.headers.get("x-gateway-fallback-count")).toBe("0");
    expect(mockRequestCount).toBe(5);

    // Subsequent traffic continues going to recovered primary `mock`
    const normalAfterRecovery = await sendChat(chainAlias);
    expect(normalAfterRecovery.status).toBe(200);
    expect(normalAfterRecovery.headers.get("x-gateway-provider")).toBe("mock");
    expect(mockRequestCount).toBe(6);

    expect(transitions.map((t) => `${t.provider}:${t.from}->${t.to}`)).toEqual([
      "mock:closed->open",
      "mock:open->half_open",
      "mock:half_open->open",
      "mock:open->half_open",
      "mock:half_open->closed",
    ]);
  });

  it("reconciles rate-limit spend using the winning fallback provider pricing and refunds on total failure", async () => {
    const reconciliations: RateLimitReconciliationResult[] = [];
    const unreachableUrl = await getUnusedPortUrl();

    const gatewayUrl = await startLocalGateway({
      openaiBaseUrl: unreachableUrl,
      openaiApiKey: "sk-down",
      pricingOverrides: {
        "gpt-4o": {
          inputPer1MUsd: 10.0,
          outputPer1MUsd: 30.0,
        },
        "mock-cheap": {
          inputPer1MUsd: 0.1,
          outputPer1MUsd: 0.2,
        },
      },
      onRateLimitReconcile: (ev) => {
        reconciliations.push(ev);
      },
    });

    const { rawKey, record } = await issueKey("failover-ratelimit", {
      rpmLimit: 20,
      tpmLimit: 100_000,
      usdBudgetLimit: "1.000000",
    });

    const fallbackAlias = await createAlias("rl-fallback", [
      { provider: "openai", model: "gpt-4o" },
      { provider: "mock", model: "mock-cheap" },
    ]);

    const res = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: fallbackAlias,
        max_tokens: 100,
        messages: [{ role: "user", content: "Hello fallback rate limit reconciliation" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("mock");

    // Allow async reconciliation to settle
    await new Promise((r) => setTimeout(r, 80));
    expect(reconciliations.length).toBeGreaterThanOrEqual(1);
    const lastReconcile = reconciliations[0]!;
    // Winning provider was cheap mock (cost << 50000 nanodollars), NOT expensive gpt-4o
    expect(lastReconcile.actualCostNanodollars).toBeLessThan(50_000);
    expect(lastReconcile.deltaCostNanodollars).toBeLessThan(0);

    // Verify full refund (0, 0) when every target in chain fails
    const failOnlyAlias = await createAlias("rl-fail-only", [
      { provider: "openai", model: "gpt-4o" },
    ]);
    const failRes = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: failOnlyAlias,
        max_tokens: 50,
        messages: [{ role: "user", content: "All fail" }],
      }),
    });
    expect(failRes.status).toBe(502);

    await new Promise((r) => setTimeout(r, 80));
    expect(reconciliations).toHaveLength(2);
    expect(reconciliations[1]!.actualTokens).toBe(0);
    expect(reconciliations[1]!.actualCostNanodollars).toBe(0);

    const usdSpent = Number(await sharedRedis.get(`gw:rl:usd:${record.id}`));
    expect(usdSpent).toBe(lastReconcile.actualCostNanodollars);
  });

  it("executes multi-provider failover end-to-end against the live Dockerized gateway", async () => {
    const { rawKey } = await issueKey("live-failover");
    const alias = await createAlias("live-chain", [
      { provider: "openai", model: "gpt-4o" },
      { provider: "mock", model: "mock-live-fallback" },
    ]);

    const res = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: alias,
        messages: [{ role: "user", content: "Live container failover check" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("mock");
    expect(res.headers.get("x-gateway-fallback-count")).toBe("1");
    const body = (await res.json()) as { model: string };
    expect(body.model).toBe("mock-live-fallback");
  });
});

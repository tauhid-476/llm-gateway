import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { serve } from "@hono/node-server";
import { SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import { createVirtualKeyRecord } from "../../apps/gateway/src/auth/virtual-keys.js";
import { loadConfig, type GatewayConfig } from "../../apps/gateway/src/config.js";
import {
  createDb,
  createPostgresPool,
  modelAliases,
  requestLogs,
  virtualKeys,
  type AliasTarget,
} from "../../apps/gateway/src/db.js";
import { createPostgresRequestLogger } from "../../apps/gateway/src/logging/index.js";
import { createGatewayTelemetry } from "../../apps/gateway/src/observability/index.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";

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

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolveClose, reject) => {
        server.close((err) => (err ? reject(err) : resolveClose()));
      }),
  };
}

async function getAvailablePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address");
  }
  const port = address.port;
  await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  return port;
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

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function getMetricValue(metricsText: string, metricLinePrefix: string): number | null {
  const regex = new RegExp(`^${escapeRegex(metricLinePrefix)}\\s+([0-9eE.+\\-]+)$`, "m");
  const match = regex.exec(metricsText);
  if (!match || !match[1]) {
    return null;
  }
  return Number(match[1]);
}

describe("OpenTelemetry Tracing & Prometheus Metrics Integration", () => {
  const pool = createPostgresPool(DATABASE_URL);
  const db = createDb(pool);
  const sharedRedis = createRedisClient(REDIS_URL);
  const createdKeyIds: string[] = [];
  const createdAliases: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  async function issueKey(name: string) {
    const created = await createVirtualKeyRecord(db, {
      name: `${name}-${randomUUID().slice(0, 8)}`,
    });
    createdKeyIds.push(created.record.id);
    return created;
  }

  async function createAlias(aliasPrefix: string, targets: AliasTarget[], ttftTimeoutMs = 5000) {
    const alias = `${aliasPrefix}-${randomUUID().slice(0, 8)}`;
    createdAliases.push(alias);
    await db.insert(modelAliases).values({
      alias,
      targets,
      ttftTimeoutMs,
      isActive: true,
    });
    return alias;
  }

  afterAll(async () => {
    for (const cleanup of cleanups.reverse()) {
      await cleanup();
    }
    if (createdKeyIds.length > 0) {
      await db.delete(requestLogs).where(inArray(requestLogs.virtualKeyId, createdKeyIds));
      await db.delete(virtualKeys).where(inArray(virtualKeys.id, createdKeyIds));
    }
    if (createdAliases.length > 0) {
      await db.delete(modelAliases).where(inArray(modelAliases.alias, createdAliases));
    }
    await Promise.allSettled([sharedRedis.quit(), pool.end()]);
  });

  it("exports GenAI distributed trace spans and exposes TTFT, token, USD, cache, fallback, and circuit breaker metrics on /metrics", async () => {
    const receivedTraceparents: string[] = [];

    const mockUpstream = await startHttpFakeServer(async (req, res) => {
      const traceparent = req.headers.traceparent;
      if (typeof traceparent === "string") {
        receivedTraceparents.push(traceparent);
      }

      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk));
      }
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        model?: string;
        stream?: boolean;
      };

      if (parsed.stream) {
        await new Promise((r) => setTimeout(r, 35));
        res.statusCode = 200;
        res.setHeader("content-type", "text/event-stream; charset=utf-8");
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-stream-1",
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model ?? "mock-fast",
            choices: [{ index: 0, delta: { role: "assistant", content: "Hello " }, finish_reason: null }],
          })}\n\n`,
        );
        await new Promise((r) => setTimeout(r, 15));
        res.write(
          `data: ${JSON.stringify({
            id: "chatcmpl-stream-1",
            object: "chat.completion.chunk",
            created: 1,
            model: parsed.model ?? "mock-fast",
            choices: [{ index: 0, delta: { content: "otel!" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 14, completion_tokens: 9, total_tokens: 23 },
          })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }

      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          id: "chatcmpl-json-1",
          object: "chat.completion",
          created: 1,
          model: parsed.model ?? "mock-fast",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Cached response" },
              finish_reason: "stop",
            },
          ],
          usage: {
            prompt_tokens: 11,
            completion_tokens: 7,
            total_tokens: 18,
          },
        }),
      );
    });

    const failingPrimaryUpstream = await startHttpFakeServer((_req, res) => {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            message: "Simulated primary outage",
            type: "server_error",
            code: "primary_outage",
          },
        }),
      );
    });

    const exporter = new InMemorySpanExporter();
    const telemetry = createGatewayTelemetry({
      serviceName: "llm-gateway-test",
      spanExporter: exporter,
      useSimpleSpanProcessor: true,
      includeDefaultMetrics: false,
      initialProviders: ["mock", "openai", "gemini"],
    });

    const port = await getAvailablePort();
    const config: GatewayConfig = {
      ...loadConfig(),
      port,
      mockLlmBaseUrl: mockUpstream.baseUrl,
      openaiBaseUrl: failingPrimaryUpstream.baseUrl,
      openaiApiKey: "test-openai-key",
      circuitBreakerMinimumRequests: 2,
      circuitBreakerConsecutiveFailureThreshold: 2,
      circuitBreakerFailureRateThreshold: 0.5,
      circuitBreakerCooldownMs: 30_000,
    };

    const requestLogger = createPostgresRequestLogger({
      db,
      batchSize: 10,
      flushIntervalMs: 50,
    });

    const app = createGatewayApp({
      config,
      postgres: pool,
      redis: sharedRedis,
      db,
      requestLogger,
      telemetry,
    });

    const server = serve({ fetch: app.fetch, port, hostname: "127.0.0.1" });
    cleanups.push(async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await requestLogger.shutdown();
      await telemetry.shutdown();
      await mockUpstream.close();
      await failingPrimaryUpstream.close();
    });

    const baseUrl = `http://127.0.0.1:${port}`;
    const key = await issueKey("obs-test");
    const mockAlias = await createAlias("obs-mock", [{ provider: "mock", model: "mock-fast" }]);
    const failoverAlias = await createAlias("obs-failover", [
      { provider: "openai", model: "gpt-4o-mini" },
      { provider: "mock", model: "mock-fast" },
    ]);

    const uniquePrompt = `obs-prompt-${randomUUID()}`;

    // 1. Non-streaming cache miss
    const missRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key.rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: mockAlias,
        temperature: 0,
        messages: [{ role: "user", content: uniquePrompt }],
      }),
    });
    expect(missRes.status).toBe(200);
    expect(missRes.headers.get("x-gateway-cache")).toBe("MISS");
    await missRes.json();

    // Verify trace spans for non-streaming request
    await telemetry.forceFlush();
    const firstBatchSpans = exporter.getFinishedSpans();
    const rootSpan = firstBatchSpans.find((s) => s.name === "POST /v1/chat/completions");
    const authSpan = firstBatchSpans.find((s) => s.name === "gateway.auth");
    const cacheMissSpan = firstBatchSpans.find((s) => s.name === "gateway.cache.lookup");
    const rateLimitSpan = firstBatchSpans.find((s) => s.name === "gateway.rate_limit");
    const upstreamSpan = firstBatchSpans.find((s) => s.name === "gateway.upstream.call");

    expect(rootSpan).toBeDefined();
    expect(authSpan?.parentSpanContext?.spanId).toBe(rootSpan?.spanContext().spanId);
    expect(cacheMissSpan?.attributes["gateway.cache.hit"]).toBe(false);
    expect(rateLimitSpan?.attributes["gateway.rate_limit.allowed"]).toBe(true);
    expect(upstreamSpan?.attributes["gen_ai.system"]).toBe("mock");
    expect(upstreamSpan?.attributes["gen_ai.request.model"]).toBe("mock-fast");
    expect(upstreamSpan?.attributes["gen_ai.usage.input_tokens"]).toBe(11);
    expect(upstreamSpan?.attributes["gen_ai.usage.output_tokens"]).toBe(7);
    expect(receivedTraceparents.length).toBeGreaterThanOrEqual(1);
    expect(receivedTraceparents[0]).toContain(rootSpan!.spanContext().traceId);

    // 2. Non-streaming cache hit
    exporter.reset();
    const hitRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key.rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: mockAlias,
        temperature: 0,
        messages: [{ role: "user", content: uniquePrompt }],
      }),
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("x-gateway-cache")).toBe("HIT");
    await hitRes.json();

    await telemetry.forceFlush();
    const cacheHitSpans = exporter.getFinishedSpans();
    expect(cacheHitSpans.find((s) => s.name === "gateway.cache.lookup")?.attributes["gateway.cache.hit"]).toBe(
      true,
    );
    expect(cacheHitSpans.find((s) => s.name === "gateway.upstream.call")).toBeUndefined();

    // 3. Streaming request -> deferred span end + TTFT metric
    exporter.reset();
    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key.rawKey}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: mockAlias,
        stream: true,
        messages: [{ role: "user", content: `stream-${randomUUID()}` }],
      }),
    });
    expect(streamRes.status).toBe(200);
    const sseText = await readSseBodyText(streamRes);
    expect(sseText).toContain("otel!");

    // Allow microtask/stream flush callback to settle
    await new Promise((r) => setTimeout(r, 30));
    await telemetry.forceFlush();
    const streamSpans = exporter.getFinishedSpans();
    const streamRoot = streamSpans.find((s) => s.name === "POST /v1/chat/completions");
    const streamUpstream = streamSpans.find((s) => s.name === "gateway.upstream.call");
    expect(streamRoot).toBeDefined();
    expect(streamUpstream?.attributes["gen_ai.usage.input_tokens"]).toBe(14);
    expect(streamUpstream?.attributes["gen_ai.usage.output_tokens"]).toBe(9);
    expect(streamUpstream?.events.some((e) => e.name === "gen_ai.first_chunk")).toBe(true);
    expect(Number(streamUpstream?.attributes["gateway.ttft_ms"])).toBeGreaterThan(0);

    // 4. Two failover requests -> fallback hops + openai circuit breaker trips OPEN (2)
    for (let i = 0; i < 2; i++) {
      exporter.reset();
      const failoverRes = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${key.rawKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: failoverAlias,
          messages: [{ role: "user", content: `failover-${i}-${randomUUID()}` }],
        }),
      });
      expect(failoverRes.status).toBe(200);
      expect(failoverRes.headers.get("x-gateway-provider")).toBe("mock");
      expect(failoverRes.headers.get("x-gateway-fallback-count")).toBe("1");
      await failoverRes.json();

      await telemetry.forceFlush();
      const failoverSpans = exporter.getFinishedSpans();
      const hopSpan = failoverSpans.find((s) => s.name === "gateway.fallback.hop");
      const upstreamSpans = failoverSpans.filter((s) => s.name === "gateway.upstream.call");
      expect(hopSpan?.attributes["gateway.fallback.from_provider"]).toBe("openai");
      expect(hopSpan?.attributes["gateway.fallback.to_provider"]).toBe("mock");
      expect(upstreamSpans).toHaveLength(2);
      expect(upstreamSpans[0]?.status.code).toBe(SpanStatusCode.ERROR);
      expect(upstreamSpans[1]?.status.code).toBe(SpanStatusCode.OK);
    }

    // 5. Scrape GET /metrics and assert all required Prometheus metrics incremented accurately
    const metricsRes = await fetch(`${baseUrl}/metrics`);
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get("content-type")).toContain("text/plain");
    const metricsText = await metricsRes.text();

    expect(
      getMetricValue(
        metricsText,
        `llm_gateway_ttft_seconds_count{provider="mock",model_alias="${mockAlias}"}`,
      ),
    ).toBe(1);
    expect(
      getMetricValue(
        metricsText,
        `llm_gateway_tokens_total{direction="input",provider="mock",model_alias="${mockAlias}"}`,
      ),
    ).toBe(25);
    expect(
      getMetricValue(
        metricsText,
        `llm_gateway_tokens_total{direction="output",provider="mock",model_alias="${mockAlias}"}`,
      ),
    ).toBe(16);
    expect(
      getMetricValue(
        metricsText,
        `llm_gateway_usd_spend_total{provider="mock",model_alias="${mockAlias}"}`,
      ),
    ).toBeGreaterThan(0);
    expect(
      getMetricValue(
        metricsText,
        `llm_gateway_cache_requests_total{result="hit",model_alias="${mockAlias}"}`,
      ),
    ).toBe(1);
    expect(
      getMetricValue(
        metricsText,
        `llm_gateway_cache_requests_total{result="miss",model_alias="${mockAlias}"}`,
      ),
    ).toBe(1);
    expect(
      getMetricValue(
        metricsText,
        `llm_gateway_fallbacks_total{from_provider="openai",to_provider="mock",model_alias="${failoverAlias}",reason="server_error"}`,
      ),
    ).toBe(2);
    expect(
      getMetricValue(
        metricsText,
        `llm_gateway_provider_errors_total{provider="openai",reason="server_error",status_code="500"}`,
      ),
    ).toBe(2);
    expect(
      getMetricValue(metricsText, 'llm_gateway_circuit_breaker_state{provider="openai"}'),
    ).toBe(2);
    expect(
      getMetricValue(
        metricsText,
        'llm_gateway_circuit_breaker_transitions_total{provider="openai",from="closed",to="open",reason="consecutive_failures_threshold"}',
      ),
    ).toBe(1);
  });
});

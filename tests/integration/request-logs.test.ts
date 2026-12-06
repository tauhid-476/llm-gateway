import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { asc, eq, inArray } from "drizzle-orm";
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
  type RequestLog,
} from "../../apps/gateway/src/db.js";
import {
  createPostgresRequestLogger,
  type RequestLogger,
} from "../../apps/gateway/src/logging/index.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";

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

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Expected TCP address for fake server");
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

async function waitFor<T>(
  check: () => Promise<T | null | undefined>,
  timeoutMs = 5000,
  intervalMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await check();
    if (result !== null && result !== undefined) {
      return result;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("Async PostgreSQL Request & Usage Logging", () => {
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

  async function fetchLogsForKey(virtualKeyId: string): Promise<RequestLog[]> {
    return db
      .select()
      .from(requestLogs)
      .where(eq(requestLogs.virtualKeyId, virtualKeyId))
      .orderBy(asc(requestLogs.createdAt));
  }

  async function startLocalGateway(options?: {
    configOverrides?: Partial<GatewayConfig>;
    requestLogger?: RequestLogger;
  }): Promise<{ baseUrl: string; logger: RequestLogger }> {
    const config: GatewayConfig = {
      ...loadConfig(),
      mockLlmBaseUrl: MOCK_LLM_URL,
      requestLogFlushIntervalMs: 50,
      ...options?.configOverrides,
    };
    const redis = createRedisClient(REDIS_URL);
    const logger =
      options?.requestLogger ??
      createPostgresRequestLogger({
        db,
        batchSize: config.requestLogBatchSize,
        flushIntervalMs: config.requestLogFlushIntervalMs,
        maxBufferSize: config.requestLogMaxBufferSize,
      });

    const app = createGatewayApp({
      config,
      postgres: pool,
      redis,
      db,
      requestLogger: logger,
    });

    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });

    cleanups.push(async () => {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await logger.shutdown();
      redis.disconnect();
    });

    await new Promise<void>((resolveListen) => server.once("listening", () => resolveListen()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    return { baseUrl: `http://127.0.0.1:${address.port}`, logger };
  }

  afterAll(async () => {
    await Promise.allSettled(cleanups.map((fn) => fn()));
    if (createdKeyIds.length > 0) {
      await db.delete(requestLogs).where(inArray(requestLogs.virtualKeyId, createdKeyIds));
      await db.delete(virtualKeys).where(inArray(virtualKeys.id, createdKeyIds));
    }
    if (createdAliases.length > 0) {
      await db.delete(modelAliases).where(inArray(modelAliases.alias, createdAliases));
    }
    sharedRedis.disconnect();
    await pool.end();
  });

  it("persists accurate request_logs rows for normal non-streaming and streaming completions", async () => {
    const { record, rawKey } = await issueKey("normal-completion-logs");
    const { baseUrl, logger } = await startLocalGateway();

    // 1. Non-streaming completion
    const jsonRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-prompt-tokens": "25",
        "x-mock-completion-tokens": "15",
        "x-mock-response": "Logged JSON response",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Log JSON test" }],
      }),
    });
    expect(jsonRes.status).toBe(200);
    await jsonRes.json();

    // 2. Streaming SSE completion
    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-ttft-ms": "60",
        "x-mock-chunk-delay-ms": "15",
        "x-mock-prompt-tokens": "30",
        "x-mock-completion-tokens": "20",
        "x-mock-response": "One Two Three",
      },
      body: JSON.stringify({
        model: "smart",
        messages: [{ role: "user", content: "Log stream test" }],
        stream: true,
      }),
    });
    expect(streamRes.status).toBe(200);
    await readSseBodyText(streamRes);

    await logger.flush();

    const rows = await fetchLogsForKey(record.id);
    expect(rows).toHaveLength(2);

    const jsonRow = rows.find((r) => r.stream === false);
    expect(jsonRow).toBeDefined();
    expect(jsonRow!.virtualKeyId).toBe(record.id);
    expect(jsonRow!.modelAlias).toBe("fast");
    expect(jsonRow!.resolvedProvider).toBe("mock");
    expect(jsonRow!.resolvedModel).toBe("mock-fast");
    expect(jsonRow!.inputTokens).toBe(25);
    expect(jsonRow!.outputTokens).toBe(15);
    expect(Number(jsonRow!.estimatedUsdCost)).toBeGreaterThan(0);
    expect(jsonRow!.ttftMs).toBeNull();
    expect(jsonRow!.totalLatencyMs).toBeGreaterThan(0);
    expect(jsonRow!.statusCode).toBe(200);
    expect(jsonRow!.cacheHit).toBe(false);
    expect(jsonRow!.fallbackCount).toBe(0);
    expect(jsonRow!.createdAt).toBeInstanceOf(Date);

    const streamRow = rows.find((r) => r.stream === true);
    expect(streamRow).toBeDefined();
    expect(streamRow!.virtualKeyId).toBe(record.id);
    expect(streamRow!.modelAlias).toBe("smart");
    expect(streamRow!.resolvedProvider).toBe("mock");
    expect(streamRow!.resolvedModel).toBe("mock-smart");
    expect(streamRow!.inputTokens).toBe(30);
    expect(streamRow!.outputTokens).toBe(20);
    expect(Number(streamRow!.estimatedUsdCost)).toBeGreaterThan(0);
    expect(streamRow!.ttftMs).not.toBeNull();
    expect(streamRow!.ttftMs!).toBeGreaterThanOrEqual(45);
    expect(streamRow!.totalLatencyMs).toBeGreaterThanOrEqual(streamRow!.ttftMs!);
    expect(streamRow!.statusCode).toBe(200);
    expect(streamRow!.cacheHit).toBe(false);
    expect(streamRow!.fallbackCount).toBe(0);
    expect(streamRow!.createdAt).toBeInstanceOf(Date);
  });

  it("persists cache_hit = true rows for JSON and SSE prompt cache hits with zero provider cost", async () => {
    const { record, rawKey } = await issueKey("cache-hit-logs");
    const { baseUrl, logger } = await startLocalGateway();
    const uniquePrompt = `cache-log-prompt-${randomUUID()}`;

    const sendCachedCandidate = (stream: boolean) =>
      fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
          "x-mock-prompt-tokens": "40",
          "x-mock-completion-tokens": "12",
          "x-mock-response": "Deterministic cached answer",
        },
        body: JSON.stringify({
          model: "fast",
          temperature: 0,
          stream,
          messages: [{ role: "user", content: uniquePrompt }],
        }),
      });

    // JSON miss then hit
    const jsonMiss = await sendCachedCandidate(false);
    expect(jsonMiss.status).toBe(200);
    expect(jsonMiss.headers.get("x-gateway-cache")).toBe("MISS");
    await jsonMiss.json();

    const jsonHit = await sendCachedCandidate(false);
    expect(jsonHit.status).toBe(200);
    expect(jsonHit.headers.get("x-gateway-cache")).toBe("HIT");
    await jsonHit.json();

    // Streaming miss then hit
    const streamMiss = await sendCachedCandidate(true);
    expect(streamMiss.status).toBe(200);
    expect(streamMiss.headers.get("x-gateway-cache")).toBe("MISS");
    await readSseBodyText(streamMiss);

    const streamHit = await sendCachedCandidate(true);
    expect(streamHit.status).toBe(200);
    expect(streamHit.headers.get("x-gateway-cache")).toBe("HIT");
    await readSseBodyText(streamHit);

    await logger.flush();

    const rows = await fetchLogsForKey(record.id);
    expect(rows).toHaveLength(4);

    const misses = rows.filter((r) => !r.cacheHit);
    const hits = rows.filter((r) => r.cacheHit);
    expect(misses).toHaveLength(2);
    expect(hits).toHaveLength(2);

    for (const hit of hits) {
      expect(hit.statusCode).toBe(200);
      expect(hit.cacheHit).toBe(true);
      expect(hit.resolvedProvider).toBeNull();
      expect(hit.inputTokens).toBe(0);
      expect(hit.outputTokens).toBe(0);
      expect(Number(hit.estimatedUsdCost)).toBe(0);
      expect(hit.fallbackCount).toBe(0);
    }
  });

  it("persists 429 rows when requests are rejected by the rate limiter", async () => {
    const { record, rawKey } = await issueKey("rate-limit-logs", {
      rpmLimit: 1,
    });
    const { baseUrl, logger } = await startLocalGateway();

    const firstRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Allowed request" }],
      }),
    });
    expect(firstRes.status).toBe(200);
    await firstRes.json();

    const secondRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Rate limited request" }],
      }),
    });
    expect(secondRes.status).toBe(429);
    await secondRes.json();

    await logger.flush();

    const rows = await fetchLogsForKey(record.id);
    expect(rows).toHaveLength(2);

    const okRow = rows.find((r) => r.statusCode === 200);
    const limitedRow = rows.find((r) => r.statusCode === 429);

    expect(okRow).toBeDefined();
    expect(limitedRow).toBeDefined();
    expect(limitedRow!.virtualKeyId).toBe(record.id);
    expect(limitedRow!.modelAlias).toBe("fast");
    expect(limitedRow!.resolvedProvider).toBeNull();
    expect(limitedRow!.inputTokens).toBe(0);
    expect(limitedRow!.outputTokens).toBe(0);
    expect(Number(limitedRow!.estimatedUsdCost)).toBe(0);
    expect(limitedRow!.ttftMs).toBeNull();
    expect(limitedRow!.cacheHit).toBe(false);
    expect(limitedRow!.fallbackCount).toBe(0);
    expect(limitedRow!.errorCode).toBe("rpm_limit_exceeded");
  });

  it("persists fallback_count > 0 when primary provider fails over to fallback provider", async () => {
    const failingOpenAi = await startHttpFakeServer((_req, res) => {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          error: {
            message: "Primary provider failure",
            type: "server_error",
            code: "upstream_500",
          },
        }),
      );
    });
    cleanups.push(failingOpenAi.close);

    const alias = await createAlias("failover-log-alias", [
      { provider: "openai", model: "gpt-4o-mini" },
      { provider: "mock", model: "mock-smart" },
    ]);

    const { record, rawKey } = await issueKey("failover-logs");
    const { baseUrl, logger } = await startLocalGateway({
      configOverrides: {
        openaiBaseUrl: failingOpenAi.baseUrl,
        openaiApiKey: "sk-test-openai-key",
      },
    });

    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-prompt-tokens": "18",
        "x-mock-completion-tokens": "9",
      },
      body: JSON.stringify({
        model: alias,
        messages: [{ role: "user", content: "Trigger failover logging" }],
      }),
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("x-gateway-provider")).toBe("mock");
    expect(res.headers.get("x-gateway-fallback-count")).toBe("1");
    await res.json();

    await logger.flush();

    const rows = await fetchLogsForKey(record.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.modelAlias).toBe(alias);
    expect(rows[0]!.resolvedProvider).toBe("mock");
    expect(rows[0]!.resolvedModel).toBe("mock-smart");
    expect(rows[0]!.fallbackCount).toBe(1);
    expect(rows[0]!.statusCode).toBe(200);
    expect(rows[0]!.cacheHit).toBe(false);
    expect(rows[0]!.inputTokens).toBe(18);
    expect(rows[0]!.outputTokens).toBe(9);
    expect(Number(rows[0]!.estimatedUsdCost)).toBeGreaterThan(0);
  });

  it("never blocks request latency or streaming TTFT even when PostgreSQL writes are artificially slow", async () => {
    const { record, rawKey } = await issueKey("non-blocking-logs");
    const slowDelayMs = 600;

    const slowLogger = createPostgresRequestLogger({
      db,
      batchSize: 1,
      flushIntervalMs: 10,
      insertRows: async (rows) => {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, slowDelayMs));
        await db.insert(requestLogs).values(rows);
      },
    });

    const { baseUrl } = await startLocalGateway({
      requestLogger: slowLogger,
    });

    // Non-streaming request must finish well before the 600ms Postgres write completes.
    const jsonStart = performance.now();
    const jsonRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Fast despite slow DB log insert",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Non-blocking JSON" }],
      }),
    });
    expect(jsonRes.status).toBe(200);
    await jsonRes.json();
    const jsonElapsedMs = performance.now() - jsonStart;
    expect(jsonElapsedMs).toBeLessThan(250);

    // Streaming TTFT & full stream delivery must also complete before the 600ms Postgres write.
    const streamStart = performance.now();
    const streamRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-ttft-ms": "15",
        "x-mock-chunk-delay-ms": "10",
        "x-mock-response": "Fast stream",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Non-blocking stream" }],
        stream: true,
      }),
    });
    expect(streamRes.status).toBe(200);
    await readSseBodyText(streamRes);
    const streamElapsedMs = performance.now() - streamStart;
    expect(streamElapsedMs).toBeLessThan(250);

    // Rows are not in DB yet immediately after responses returned, but arrive once slow insert completes.
    const rowsAfterWait = await waitFor(async () => {
      const rows = await fetchLogsForKey(record.id);
      return rows.length === 2 ? rows : null;
    }, 3000);

    expect(rowsAfterWait).toHaveLength(2);
  });

  it("flushes buffered logs on graceful SIGTERM shutdown before the gateway process exits", async () => {
    const { record, rawKey } = await issueKey("graceful-shutdown-logs");
    const port = await getAvailablePort();
    const entrypoint = resolve(process.cwd(), "apps/gateway/dist/index.js");

    const child = spawn(process.execPath, [entrypoint], {
      env: {
        ...process.env,
        PORT: String(port),
        DATABASE_URL,
        REDIS_URL,
        MOCK_LLM_BASE_URL: MOCK_LLM_URL,
        // Long interval & large batch so logs stay buffered in memory until SIGTERM.
        REQUEST_LOG_BATCH_SIZE: "100",
        REQUEST_LOG_FLUSH_INTERVAL_MS: "60000",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const childOutput: string[] = [];
    child.stdout?.on("data", (chunk: Buffer) => childOutput.push(chunk.toString("utf8")));
    child.stderr?.on("data", (chunk: Buffer) => childOutput.push(chunk.toString("utf8")));

    try {
      await waitFor(async () => {
        try {
          const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
          return healthRes.ok ? true : null;
        } catch {
          return null;
        }
      }, 10_000);

      const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
          "x-mock-prompt-tokens": "11",
          "x-mock-completion-tokens": "7",
        },
        body: JSON.stringify({
          model: "fast",
          messages: [{ role: "user", content: "Flush me on SIGTERM" }],
        }),
      });
      expect(res.status).toBe(200);
      await res.json();

      // Confirm log is still buffered (not flushed yet).
      const beforeShutdown = await fetchLogsForKey(record.id);
      expect(beforeShutdown).toHaveLength(0);

      const exitPromise = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
        (resolveExit) => {
          child.once("exit", (code, signal) => resolveExit({ code, signal }));
        },
      );

      child.kill("SIGTERM");
      const exitResult = await exitPromise;
      expect(exitResult.code).toBe(0);

      // Immediately after process exits, buffered log must already be in PostgreSQL.
      const afterShutdown = await fetchLogsForKey(record.id);
      expect(afterShutdown).toHaveLength(1);
      expect(afterShutdown[0]!.statusCode).toBe(200);
      expect(afterShutdown[0]!.inputTokens).toBe(11);
      expect(afterShutdown[0]!.outputTokens).toBe(7);
      expect(afterShutdown[0]!.resolvedProvider).toBe("mock");
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    }
  });

  it("persists request_logs asynchronously against the live Dockerized gateway", async () => {
    const { record, rawKey } = await issueKey("live-docker-logs", { rpmLimit: 2 });
    const prompt = `live-docker-log-prompt-${randomUUID()}`;

    // 1. Cache miss completion
    const res1 = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-prompt-tokens": "14",
        "x-mock-completion-tokens": "6",
      },
      body: JSON.stringify({
        model: "fast",
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-gateway-cache")).toBe("MISS");
    await res1.json();

    // 2. Cache hit completion
    const res2 = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-gateway-cache")).toBe("HIT");
    await res2.json();

    // 3. Second non-cached request consumes RPM #2 (200), third triggers 429
    const res3 = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Second RPM slot" }],
      }),
    });
    expect(res3.status).toBe(200);
    await res3.json();

    const res4 = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Rate limited on live gateway" }],
      }),
    });
    expect(res4.status).toBe(429);
    await res4.json();

    const rows = await waitFor(async () => {
      const found = await fetchLogsForKey(record.id);
      return found.length === 4 ? found : null;
    }, 5000);

    expect(rows.some((r) => r.statusCode === 200 && r.cacheHit === false)).toBe(true);
    expect(rows.some((r) => r.statusCode === 200 && r.cacheHit === true)).toBe(true);
    expect(rows.some((r) => r.statusCode === 429 && r.cacheHit === false)).toBe(true);
  });
});

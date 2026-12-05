import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import OpenAI from "openai";
import { afterAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import { createVirtualKeyRecord } from "../../apps/gateway/src/auth/virtual-keys.js";
import { buildPromptCacheKey } from "../../apps/gateway/src/cache/index.js";
import { loadConfig } from "../../apps/gateway/src/config.js";
import { createDb, createPostgresPool, virtualKeys } from "../../apps/gateway/src/db.js";
import { createRedisRateLimiter } from "../../apps/gateway/src/ratelimit/index.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5435/llm_gateway";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6380";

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

function extractSseDeltaContent(sseText: string): string {
  let content = "";
  for (const line of sseText.split(/\r?\n/)) {
    if (!line.startsWith("data:")) {
      continue;
    }
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") {
      continue;
    }
    const parsed = JSON.parse(data) as {
      choices?: Array<{ delta?: { content?: string } }>;
    };
    const delta = parsed.choices?.[0]?.delta?.content;
    if (typeof delta === "string") {
      content += delta;
    }
  }
  return content;
}

describe("Exact-Match Redis Prompt Caching", () => {
  const pool = createPostgresPool(DATABASE_URL);
  const db = createDb(pool);
  const sharedRedis = createRedisClient(REDIS_URL);
  const createdKeyIds: string[] = [];
  const createdCacheKeys: string[] = [];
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

  function trackCacheKey(
    modelAlias: string,
    request: Parameters<typeof buildPromptCacheKey>[0]["request"],
  ) {
    const key = buildPromptCacheKey({ modelAlias, request });
    createdCacheKeys.push(key);
    return key;
  }

  async function startLocalGateway(overrides?: {
    promptCacheTtlSeconds?: number;
    fetchImpl?: typeof fetch;
  }) {
    const config = {
      ...loadConfig(),
      ...(overrides?.promptCacheTtlSeconds !== undefined
        ? { promptCacheTtlSeconds: overrides.promptCacheTtlSeconds }
        : {}),
    };
    const redis = createRedisClient(REDIS_URL);
    const app = createGatewayApp({
      config,
      postgres: pool,
      redis,
      db,
      fetchImpl: overrides?.fetchImpl,
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });

    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }

    const close = async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
    };
    cleanups.push(close);

    return {
      url: `http://127.0.0.1:${address.port}`,
      close,
    };
  }

  afterAll(async () => {
    await Promise.allSettled(cleanups.map((fn) => fn()));
    if (createdCacheKeys.length > 0) {
      await sharedRedis.del(...createdCacheKeys);
    }
    for (const id of createdKeyIds) {
      await sharedRedis.del(`gw:rl:rpm:${id}`, `gw:rl:tpm:${id}`, `gw:rl:usd:${id}`);
      await db.delete(virtualKeys).where(eq(virtualKeys.id, id));
    }
    sharedRedis.disconnect();
    await pool.end();
  });

  it("returns MISS then HIT for non-streaming deterministic requests, stores in Redis with TTL, makes zero repeat upstream calls, and consumes zero TPM/USD budget on HIT", async () => {
    let upstreamCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      upstreamCalls += 1;
      return fetch(input, init);
    };

    const gateway = await startLocalGateway({
      promptCacheTtlSeconds: 120,
      fetchImpl: countingFetch,
    });

    const { record, rawKey } = await issueKey("cache-json", {
      rpmLimit: 20,
      tpmLimit: 1000,
      usdBudgetLimit: "0.005000",
    });

    const uniquePrompt = `Deterministic JSON prompt ${randomUUID()}`;
    const payload = {
      model: "fast",
      messages: [
        { role: "system", content: "Answer precisely." },
        { role: "user", content: uniquePrompt },
      ],
      temperature: 0,
      max_tokens: 64,
    };
    const cacheKey = trackCacheKey("fast", payload);

    // 1. First request -> MISS, calls upstream once, persists in Redis with TTL
    const firstRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Deterministic cached JSON reply",
        "x-mock-prompt-tokens": "15",
        "x-mock-completion-tokens": "10",
      },
      body: JSON.stringify(payload),
    });

    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get("x-gateway-cache")).toBe("MISS");
    const firstBody = (await firstRes.json()) as {
      id: string;
      model: string;
      choices: Array<{ message: { content: string } }>;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    expect(firstBody.choices[0]?.message.content).toBe("Deterministic cached JSON reply");
    expect(upstreamCalls).toBe(1);

    const ttl = await sharedRedis.ttl(cacheKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(120);

    const limiter = createRedisRateLimiter({ redis: sharedRedis });
    await expect
      .poll(async () => (await limiter.getUsageSnapshot(record.id)).tpm)
      .toBe(25);
    const snapshotAfterMiss = await limiter.getUsageSnapshot(record.id);
    // 15 * 1,000 + 10 * 2,000 = 35,000 nanodollars
    expect(snapshotAfterMiss.usdNanodollars).toBe(35_000);
    expect(snapshotAfterMiss.rpm).toBe(1);

    // 2. Second identical request (with reordered keys + x-mock-status=500 to prove upstream is bypassed) -> HIT
    const secondRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-status": "500",
      },
      body: JSON.stringify({
        max_tokens: 64,
        temperature: 0,
        messages: [
          { content: "Answer precisely.", role: "system" },
          { content: uniquePrompt, role: "user" },
        ],
        model: "fast",
        user: "different-end-user",
      }),
    });

    expect(secondRes.status).toBe(200);
    expect(secondRes.headers.get("x-gateway-cache")).toBe("HIT");
    const secondBody = await secondRes.json();
    expect(secondBody).toEqual(firstBody);
    expect(upstreamCalls).toBe(1);

    // Rate limit buckets (RPM, TPM, USD) must remain completely unchanged on HIT
    const snapshotAfterHit = await limiter.getUsageSnapshot(record.id);
    expect(snapshotAfterHit.rpm).toBe(1);
    expect(snapshotAfterHit.tpm).toBe(25);
    expect(snapshotAfterHit.usdNanodollars).toBe(35_000);
  });

  it("returns MISS then HIT for streaming deterministic requests, replays complete SSE stream, makes zero repeat upstream calls, and consumes zero TPM/USD budget on HIT", async () => {
    let upstreamCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      upstreamCalls += 1;
      return fetch(input, init);
    };

    const gateway = await startLocalGateway({
      promptCacheTtlSeconds: 120,
      fetchImpl: countingFetch,
    });

    const { record, rawKey } = await issueKey("cache-stream", {
      rpmLimit: 20,
      tpmLimit: 1000,
      usdBudgetLimit: "0.005000",
    });

    const uniquePrompt = `Deterministic stream prompt ${randomUUID()}`;
    const payload = {
      model: "fast",
      messages: [{ role: "user", content: uniquePrompt }],
      temperature: 0,
      stream: true,
      max_tokens: 80,
    };
    trackCacheKey("fast", payload);

    // 1. First streaming request -> MISS
    const firstRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Streamed cached tokens here",
        "x-mock-chunk-delay-ms": "15",
        "x-mock-prompt-tokens": "12",
        "x-mock-completion-tokens": "8",
      },
      body: JSON.stringify(payload),
    });

    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get("x-gateway-cache")).toBe("MISS");
    expect(firstRes.headers.get("content-type")).toContain("text/event-stream");
    const firstSseText = await readSseBodyText(firstRes);
    expect(firstSseText).toContain("data: [DONE]");
    expect(extractSseDeltaContent(firstSseText)).toBe("Streamed cached tokens here");
    expect(upstreamCalls).toBe(1);

    const limiter = createRedisRateLimiter({ redis: sharedRedis });
    await expect
      .poll(async () => (await limiter.getUsageSnapshot(record.id)).tpm)
      .toBe(20);
    const snapshotAfterMiss = await limiter.getUsageSnapshot(record.id);
    // 12 * 1,000 + 8 * 2,000 = 28,000 nanodollars
    expect(snapshotAfterMiss.usdNanodollars).toBe(28_000);
    expect(snapshotAfterMiss.rpm).toBe(1);

    // 2. Second identical streaming request -> HIT, replayed verbatim with zero upstream calls
    const secondRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-status": "500",
      },
      body: JSON.stringify(payload),
    });

    expect(secondRes.status).toBe(200);
    expect(secondRes.headers.get("x-gateway-cache")).toBe("HIT");
    expect(secondRes.headers.get("content-type")).toContain("text/event-stream");
    const secondSseText = await readSseBodyText(secondRes);
    expect(secondSseText).toBe(firstSseText);
    expect(upstreamCalls).toBe(1);

    // 3. Replay also works seamlessly with the official OpenAI SDK
    const client = new OpenAI({
      baseURL: `${gateway.url}/v1`,
      apiKey: rawKey,
      maxRetries: 0,
    });
    const sdkStream = await client.chat.completions.create({
      model: "fast",
      messages: [{ role: "user", content: uniquePrompt }],
      temperature: 0,
      stream: true,
      max_tokens: 80,
    });
    const chunks: string[] = [];
    let sdkUsage: { prompt_tokens: number; completion_tokens: number; total_tokens: number } | undefined;
    for await (const chunk of sdkStream) {
      if (chunk.choices[0]?.delta?.content) {
        chunks.push(chunk.choices[0].delta.content);
      }
      if (chunk.usage) {
        sdkUsage = chunk.usage;
      }
    }
    expect(chunks.join("")).toBe("Streamed cached tokens here");
    expect(sdkUsage).toEqual({
      prompt_tokens: 12,
      completion_tokens: 8,
      total_tokens: 20,
    });
    expect(upstreamCalls).toBe(1);

    // Rate limits remain unchanged after both cache HIT replays
    const snapshotAfterHits = await limiter.getUsageSnapshot(record.id);
    expect(snapshotAfterHits.rpm).toBe(1);
    expect(snapshotAfterHits.tpm).toBe(20);
    expect(snapshotAfterHits.usdNanodollars).toBe(28_000);
  });

  it("bypasses cache reads and writes for non-eligible requests (temperature > 0 or omitted) and returns X-Gateway-Cache: MISS", async () => {
    let upstreamCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      upstreamCalls += 1;
      return fetch(input, init);
    };

    const gateway = await startLocalGateway({
      promptCacheTtlSeconds: 120,
      fetchImpl: countingFetch,
    });
    const { rawKey } = await issueKey("cache-bypass");

    const prompt = `Non-deterministic prompt ${randomUUID()}`;
    const bodyTempPositive = {
      model: "fast",
      messages: [{ role: "user", content: prompt }],
      temperature: 0.7,
    };

    const res1 = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "First creative answer",
      },
      body: JSON.stringify(bodyTempPositive),
    });
    expect(res1.status).toBe(200);
    expect(res1.headers.get("x-gateway-cache")).toBe("MISS");
    const json1 = (await res1.json()) as { choices: Array<{ message: { content: string } }> };
    expect(json1.choices[0]?.message.content).toBe("First creative answer");

    const res2 = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Second creative answer",
      },
      body: JSON.stringify(bodyTempPositive),
    });
    expect(res2.status).toBe(200);
    expect(res2.headers.get("x-gateway-cache")).toBe("MISS");
    const json2 = (await res2.json()) as { choices: Array<{ message: { content: string } }> };
    expect(json2.choices[0]?.message.content).toBe("Second creative answer");

    // Ensure no cache entry was written even if someone checks the derived key
    const derivedKey = buildPromptCacheKey({ modelAlias: "fast", request: bodyTempPositive });
    expect(await sharedRedis.get(derivedKey)).toBeNull();

    // Also test omitted temperature on streaming request
    const res3 = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Default temp stream 1",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: prompt }],
        stream: true,
      }),
    });
    expect(res3.status).toBe(200);
    expect(res3.headers.get("x-gateway-cache")).toBe("MISS");
    expect(extractSseDeltaContent(await readSseBodyText(res3))).toBe("Default temp stream 1");

    const res4 = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Default temp stream 2",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: prompt }],
        stream: true,
      }),
    });
    expect(res4.status).toBe(200);
    expect(res4.headers.get("x-gateway-cache")).toBe("MISS");
    expect(extractSseDeltaContent(await readSseBodyText(res4))).toBe("Default temp stream 2");

    expect(upstreamCalls).toBe(4);
  });

  it("does not cache failed responses or aborted streams, and respects configured TTL expiration", async () => {
    let upstreamCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      upstreamCalls += 1;
      return fetch(input, init);
    };

    const gateway = await startLocalGateway({
      promptCacheTtlSeconds: 1,
      fetchImpl: countingFetch,
    });
    const { rawKey } = await issueKey("cache-errors-ttl");

    const prompt = `Error and TTL test ${randomUUID()}`;
    const jsonPayload = {
      model: "fast",
      messages: [{ role: "user", content: prompt }],
      temperature: 0,
    };
    trackCacheKey("fast", jsonPayload);

    // 1. Upstream 500 must NOT be cached
    const errRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-status": "500",
      },
      body: JSON.stringify(jsonPayload),
    });
    expect(errRes.status).toBe(500);
    expect(errRes.headers.get("x-gateway-cache")).toBe("MISS");

    // 2. Subsequent healthy request -> MISS, caches with 1s TTL
    const okRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Recovered answer",
      },
      body: JSON.stringify(jsonPayload),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-gateway-cache")).toBe("MISS");
    expect(upstreamCalls).toBe(2);

    // 3. Immediate repeat -> HIT
    const hitRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify(jsonPayload),
    });
    expect(hitRes.status).toBe(200);
    expect(hitRes.headers.get("x-gateway-cache")).toBe("HIT");
    expect(upstreamCalls).toBe(2);

    // 4. Wait for 1s TTL expiration -> next request is MISS again
    await new Promise((resolve) => setTimeout(resolve, 1150));
    const expiredRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "After TTL refresh",
      },
      body: JSON.stringify(jsonPayload),
    });
    expect(expiredRes.status).toBe(200);
    expect(expiredRes.headers.get("x-gateway-cache")).toBe("MISS");
    const expiredJson = (await expiredRes.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    expect(expiredJson.choices[0]?.message.content).toBe("After TTL refresh");
    expect(upstreamCalls).toBe(3);

    // 5. Aborted deterministic stream must NOT be cached
    const abortPrompt = `Abort stream prompt ${randomUUID()}`;
    const streamPayload = {
      model: "fast",
      messages: [{ role: "user", content: abortPrompt }],
      temperature: 0,
      stream: true,
    };
    trackCacheKey("fast", streamPayload);

    const abortController = new AbortController();
    const abortedStreamRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      signal: abortController.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-chunk-delay-ms": "40",
        "x-mock-response": "one two three four five six seven eight",
      },
      body: JSON.stringify(streamPayload),
    });
    expect(abortedStreamRes.status).toBe(200);
    const reader = abortedStreamRes.body!.getReader();
    await reader.read();
    abortController.abort();
    await reader.cancel().catch(() => {});

    // Give stream cancellation handler a moment to settle
    await new Promise((resolve) => setTimeout(resolve, 50));

    const completeStreamRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "complete stream response",
      },
      body: JSON.stringify(streamPayload),
    });
    expect(completeStreamRes.status).toBe(200);
    expect(completeStreamRes.headers.get("x-gateway-cache")).toBe("MISS");
    const completedText = await readSseBodyText(completeStreamRes);
    expect(extractSseDeltaContent(completedText)).toBe("complete stream response");
  });

  it("works end-to-end against the live Dockerized gateway for both JSON and SSE requests", async () => {
    const { rawKey } = await issueKey("live-gateway-cache");

    const jsonPayload = {
      model: "fast",
      messages: [{ role: "user", content: `Live JSON cache ${randomUUID()}` }],
      temperature: 0,
    };
    trackCacheKey("fast", jsonPayload);

    const jsonMiss = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Live cached JSON",
      },
      body: JSON.stringify(jsonPayload),
    });
    expect(jsonMiss.status).toBe(200);
    expect(jsonMiss.headers.get("x-gateway-cache")).toBe("MISS");
    const jsonMissBody = await jsonMiss.json();

    const jsonHit = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-status": "500",
      },
      body: JSON.stringify(jsonPayload),
    });
    expect(jsonHit.status).toBe(200);
    expect(jsonHit.headers.get("x-gateway-cache")).toBe("HIT");
    expect(await jsonHit.json()).toEqual(jsonMissBody);

    const streamPayload = {
      model: "fast",
      messages: [{ role: "user", content: `Live SSE cache ${randomUUID()}` }],
      temperature: 0,
      stream: true,
    };
    trackCacheKey("fast", streamPayload);

    const sseMiss = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Live cached SSE stream",
      },
      body: JSON.stringify(streamPayload),
    });
    expect(sseMiss.status).toBe(200);
    expect(sseMiss.headers.get("x-gateway-cache")).toBe("MISS");
    const sseMissText = await readSseBodyText(sseMiss);

    const sseHit = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-status": "500",
      },
      body: JSON.stringify(streamPayload),
    });
    expect(sseHit.status).toBe(200);
    expect(sseHit.headers.get("x-gateway-cache")).toBe("HIT");
    expect(await readSseBodyText(sseHit)).toBe(sseMissText);
  });
});

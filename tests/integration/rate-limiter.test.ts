import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import { createVirtualKeyRecord } from "../../apps/gateway/src/auth/virtual-keys.js";
import { loadConfig } from "../../apps/gateway/src/config.js";
import { createDb, createPostgresPool, virtualKeys } from "../../apps/gateway/src/db.js";
import {
  createRedisRateLimiter,
  type RateLimitReconciliationResult,
} from "../../apps/gateway/src/ratelimit/index.js";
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

describe("Estimate-and-Reconcile Atomic Redis Rate Limiter (RPM, TPM, USD)", () => {
  const pool = createPostgresPool(DATABASE_URL);
  const db = createDb(pool);
  const sharedRedis = createRedisClient(REDIS_URL);
  const createdKeyIds: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  async function issueLimitedKey(
    name: string,
    limits: {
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

  async function cleanupRedisKeysFor(virtualKeyId: string) {
    await sharedRedis.del(
      `gw:rl:rpm:${virtualKeyId}`,
      `gw:rl:tpm:${virtualKeyId}`,
      `gw:rl:usd:${virtualKeyId}`,
    );
  }

  async function startLocalGateway(overrides?: {
    defaultMaxTokens?: number;
    fetchImpl?: typeof fetch;
    onRateLimitReconcile?: (event: RateLimitReconciliationResult) => void | Promise<void>;
  }) {
    const config = {
      ...loadConfig(),
      ...(overrides?.defaultMaxTokens !== undefined
        ? { defaultMaxTokens: overrides.defaultMaxTokens }
        : {}),
    };
    const redis = createRedisClient(REDIS_URL);
    const app = createGatewayApp({
      config,
      postgres: pool,
      redis,
      db,
      fetchImpl: overrides?.fetchImpl,
      onRateLimitReconcile: overrides?.onRateLimitReconcile,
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
      redis,
      close,
    };
  }

  afterAll(async () => {
    await Promise.allSettled(cleanups.map((fn) => fn()));
    for (const id of createdKeyIds) {
      await cleanupRedisKeysFor(id);
      await db.delete(virtualKeys).where(eq(virtualKeys.id, id));
    }
    sharedRedis.disconnect();
    await pool.end();
  });

  it("enforces RPM limits with 429 + Retry-After without calling the upstream provider", async () => {
    let upstreamCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      upstreamCalls += 1;
      return fetch(input, init);
    };

    const gateway = await startLocalGateway({ fetchImpl: countingFetch });
    const { record, rawKey } = await issueLimitedKey("rpm-only", { rpmLimit: 3 });

    for (let i = 0; i < 3; i += 1) {
      const res = await fetch(`${gateway.url}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${rawKey}`,
          "x-mock-response": `ok-${i}`,
        },
        body: JSON.stringify({
          model: "fast",
          messages: [{ role: "user", content: "hi" }],
          max_tokens: 16,
        }),
      });
      expect(res.status).toBe(200);
    }

    expect(upstreamCalls).toBe(3);

    const rejected = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "should be rejected" }],
        max_tokens: 16,
      }),
    });

    expect(rejected.status).toBe(429);
    const retryAfter = Number.parseInt(rejected.headers.get("retry-after") ?? "", 10);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);

    const errBody = (await rejected.json()) as {
      error: { type: string; code: string; message: string };
    };
    expect(errBody.error.type).toBe("rate_limit_error");
    expect(errBody.error.code).toBe("rpm_limit_exceeded");
    expect(upstreamCalls).toBe(3);

    const snapshot = await createRedisRateLimiter({ redis: sharedRedis }).getUsageSnapshot(
      record.id,
    );
    expect(snapshot.rpm).toBe(3);
  });

  it("checks RPM, TPM, and USD atomically so a rejection in one bucket does not consume others", async () => {
    let upstreamCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      upstreamCalls += 1;
      return fetch(input, init);
    };

    const gateway = await startLocalGateway({ fetchImpl: countingFetch });
    const { record, rawKey } = await issueLimitedKey("atomic-all-three", {
      rpmLimit: 10,
      tpmLimit: 1000,
      usdBudgetLimit: "0.000500", // $0.0005 = 500,000 nanodollars
    });

    // Request asks for max_tokens: 500 on mock-fast ($2/1M output => $0.001000 > $0.000500 budget)
    // RPM (1 <= 10) and TPM (~510 <= 1000) would pass, but USD fails -> neither RPM nor TPM may increment.
    const rejected = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "hello" }],
        max_tokens: 500,
      }),
    });

    expect(rejected.status).toBe(429);
    expect(rejected.headers.get("retry-after")).toBeTruthy();
    const errBody = (await rejected.json()) as { error: { type: string; code: string } };
    expect(errBody.error.type).toBe("rate_limit_error");
    expect(errBody.error.code).toBe("usd_budget_exceeded");
    expect(upstreamCalls).toBe(0);

    const snapshot = await createRedisRateLimiter({ redis: sharedRedis }).getUsageSnapshot(
      record.id,
    );
    expect(snapshot.rpm).toBe(0);
    expect(snapshot.tpm).toBe(0);
    expect(snapshot.usdNanodollars).toBe(0);
  });

  it("reconciles asynchronously without blocking client delivery, handles excess usage, and refunds failed upstream calls", async () => {
    const reconciliations: RateLimitReconciliationResult[] = [];
    let releaseReconcileHook!: () => void;
    let blockReconcile = true;
    const reconcileGate = new Promise<void>((resolve) => {
      releaseReconcileHook = resolve;
    });

    const gateway = await startLocalGateway({
      defaultMaxTokens: 20,
      onRateLimitReconcile: async (event) => {
        if (blockReconcile) {
          await reconcileGate;
        }
        reconciliations.push(event);
      },
    });

    const { record, rawKey } = await issueLimitedKey("async-reconcile", {
      rpmLimit: 20,
      tpmLimit: 5000,
      usdBudgetLimit: "0.010000",
    });

    // 1. Non-streaming request delivers before onRateLimitReconcile resolves
    const startJson = performance.now();
    const jsonRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-prompt-tokens": "10",
        "x-mock-completion-tokens": "60", // Exceeds defaultMaxTokens (20) -> excess usage recorded
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "short prompt" }],
      }),
    });
    const jsonElapsed = performance.now() - startJson;
    expect(jsonRes.status).toBe(200);
    expect(jsonElapsed).toBeLessThan(1500);
    const jsonBody = (await jsonRes.json()) as {
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    };
    expect(jsonBody.usage.total_tokens).toBe(70);

    // Unblock reconcile telemetry hook and verify excess delta was applied in Redis
    blockReconcile = false;
    releaseReconcileHook();

    const limiter = createRedisRateLimiter({ redis: sharedRedis });
    await expect
      .poll(async () => (await limiter.getUsageSnapshot(record.id)).tpm)
      .toBe(70);

    expect(reconciliations.length).toBeGreaterThanOrEqual(1);
    expect(reconciliations[0]?.deltaTokens).toBeGreaterThan(0);

    // 2. Upstream error refunds reserved TPM and USD completely
    const failRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-status": "500",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "fail upstream" }],
        max_tokens: 500,
      }),
    });
    expect(failRes.status).toBe(500);

    await expect
      .poll(async () => (await limiter.getUsageSnapshot(record.id)).tpm)
      .toBe(70);
    const afterFail = await limiter.getUsageSnapshot(record.id);
    // Only the 10 input ($1/1M) + 60 output ($2/1M) = 130,000 nanodollars from request 1 remains
    expect(afterFail.usdNanodollars).toBe(130_000);

    // 3. Aborted stream refunds unused reserved completion tokens
    const abortController = new AbortController();
    const streamRes = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      signal: abortController.signal,
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-chunk-delay-ms": "40",
        "x-mock-response": "one two three four five six seven eight nine ten",
      },
      body: JSON.stringify({
        model: "fast",
        stream: true,
        messages: [{ role: "user", content: "abort mid stream" }],
        max_tokens: 1000,
      }),
    });
    expect(streamRes.status).toBe(200);
    const reader = streamRes.body!.getReader();
    await reader.read(); // Read first chunk, then abort
    abortController.abort();
    await reader.cancel().catch(() => {});

    // The 1000 max_tokens reservation should NOT stay locked in Redis
    await expect
      .poll(async () => (await limiter.getUsageSnapshot(record.id)).tpm)
      .toBeLessThan(200);
  });

  it("handles 60 concurrent streaming and non-streaming requests under a tight TPM budget with zero overruns and accurate post-stream refunds", async () => {
    let upstreamCalls = 0;
    const countingFetch: typeof fetch = async (input, init) => {
      upstreamCalls += 1;
      return fetch(input, init);
    };

    const gateway = await startLocalGateway({ fetchImpl: countingFetch });
    const { record, rawKey } = await issueLimitedKey("concurrency-tpm", {
      rpmLimit: 200,
      tpmLimit: 2500,
    });

    // Prompt estimates ~12 tokens + max_tokens 400 = ~412 tokens reserved per request.
    // Under tpmLimit = 2500, at most floor(2500 / 412) = 6 parallel requests can be admitted.
    const totalRequests = 60;
    const responses = await Promise.all(
      Array.from({ length: totalRequests }, (_, idx) => {
        const isStream = idx % 2 === 0;
        return fetch(`${gateway.url}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${rawKey}`,
            "x-mock-ttft-ms": "80",
            "x-mock-chunk-delay-ms": "15",
            "x-mock-prompt-tokens": "10",
            "x-mock-completion-tokens": "15",
            "x-mock-response": "ok chunk",
          },
          body: JSON.stringify({
            model: "fast",
            stream: isStream,
            messages: [{ role: "user", content: "concurrent check" }],
            max_tokens: 400,
          }),
        }).then(async (res) => {
          if (res.status === 200 && isStream) {
            const sseText = await readSseBodyText(res);
            return { status: res.status, headers: res.headers, isStream, sseText };
          }
          const body = await res.json();
          return { status: res.status, headers: res.headers, isStream, body };
        });
      }),
    );

    const admitted = responses.filter((r) => r.status === 200);
    const rejected = responses.filter((r) => r.status === 429);

    expect(admitted.length).toBeGreaterThanOrEqual(1);
    expect(admitted.length).toBeLessThanOrEqual(6);
    expect(admitted.length + rejected.length).toBe(totalRequests);
    expect(upstreamCalls).toBe(admitted.length);

    for (const r of admitted) {
      if (r.isStream) {
        expect(r.sseText).toContain("[DONE]");
      }
    }

    for (const r of rejected) {
      const retryAfter = Number.parseInt(r.headers.get("retry-after") ?? "", 10);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      const err = r.body as { error: { type: string; code: string } };
      expect(err.error.type).toBe("rate_limit_error");
      expect(err.error.code).toBe("tpm_limit_exceeded");
    }

    // Post-stream & post-response reconciliation should refund unused tokens from ~412 down to 25 each.
    const limiter = createRedisRateLimiter({ redis: sharedRedis });
    const expectedActualTokens = admitted.length * 25;
    await expect
      .poll(async () => (await limiter.getUsageSnapshot(record.id)).tpm)
      .toBe(expectedActualTokens);

    // With refunded TPM capacity, a follow-up request succeeds immediately.
    const followUp = await fetch(`${gateway.url}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-prompt-tokens": "10",
        "x-mock-completion-tokens": "15",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "after refund" }],
        max_tokens: 400,
      }),
    });
    expect(followUp.status).toBe(200);
  });

  it("enforces tight USD budget across 56 concurrent streaming and non-streaming requests on the live gateway with exact post-stream USD refunds", async () => {
    // mock-fast pricing: $1.00 / 1M input (1,000 nanodollars/token), $2.00 / 1M output (2,000 nanodollars/token)
    // With max_tokens: 500 + ~12 prompt tokens -> ~1,012,000 nanodollars ($0.001012) reserved per request.
    // Under $0.005000 (5,000,000 nanodollars) budget, at most 4 concurrent requests can be admitted!
    const { record, rawKey } = await issueLimitedKey("live-concurrency-usd", {
      rpmLimit: 200,
      tpmLimit: 100_000,
      usdBudgetLimit: "0.005000",
    });

    const totalRequests = 56;
    const responses = await Promise.all(
      Array.from({ length: totalRequests }, (_, idx) => {
        const isStream = idx % 2 === 0;
        return fetch(`${GATEWAY_URL}/v1/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${rawKey}`,
            "x-mock-ttft-ms": "80",
            "x-mock-chunk-delay-ms": "15",
            "x-mock-prompt-tokens": "10",
            "x-mock-completion-tokens": "20",
            "x-mock-response": "hello world",
          },
          body: JSON.stringify({
            model: "fast",
            stream: isStream,
            messages: [{ role: "user", content: "usd concurrency check" }],
            max_tokens: 500,
          }),
        }).then(async (res) => {
          if (res.status === 200 && isStream) {
            const sseText = await readSseBodyText(res);
            return { status: res.status, headers: res.headers, isStream, sseText };
          }
          const body = await res.json();
          return { status: res.status, headers: res.headers, isStream, body };
        });
      }),
    );

    const admitted = responses.filter((r) => r.status === 200);
    const rejected = responses.filter((r) => r.status === 429);

    expect(admitted.length).toBeGreaterThanOrEqual(1);
    expect(admitted.length).toBeLessThanOrEqual(4);
    expect(admitted.length + rejected.length).toBe(totalRequests);

    for (const r of rejected) {
      const retryAfter = Number.parseInt(r.headers.get("retry-after") ?? "", 10);
      expect(retryAfter).toBeGreaterThanOrEqual(1);
      const err = r.body as { error: { type: string; code: string } };
      expect(err.error.type).toBe("rate_limit_error");
      expect(err.error.code).toBe("usd_budget_exceeded");
    }

    // Actual cost per admitted request: 10 * 1,000 + 20 * 2,000 = 50,000 nanodollars ($0.000050)
    const limiter = createRedisRateLimiter({ redis: sharedRedis });
    const expectedActualUsdNanodollars = admitted.length * 50_000;
    await expect
      .poll(async () => (await limiter.getUsageSnapshot(record.id)).usdNanodollars)
      .toBe(expectedActualUsdNanodollars);

    // Verify refunded USD allows additional requests
    const followUp = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
        "x-mock-prompt-tokens": "10",
        "x-mock-completion-tokens": "20",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "follow up after refund" }],
        max_tokens: 500,
      }),
    });
    expect(followUp.status).toBe(200);

    await expect
      .poll(async () => (await limiter.getUsageSnapshot(record.id)).usdNanodollars)
      .toBe((admitted.length + 1) * 50_000);
  });
});

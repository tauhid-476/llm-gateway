import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import { createVirtualKeyRecord } from "../../apps/gateway/src/auth/virtual-keys.js";
import { buildPromptCacheKey } from "../../apps/gateway/src/cache/index.js";
import { loadConfig } from "../../apps/gateway/src/config.js";
import {
  createDb,
  createPostgresPool,
  modelAliases,
  requestLogs,
  virtualKeys,
  type AliasTarget,
} from "../../apps/gateway/src/db.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";
const ADMIN_UI_URL = process.env.ADMIN_UI_URL ?? "http://localhost:3000";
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
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") continue;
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

describe("Playground Gateway Headers & Proxy Integration", () => {
  const pool = createPostgresPool(DATABASE_URL);
  const db = createDb(pool);
  const sharedRedis = createRedisClient(REDIS_URL);
  const createdKeyIds: string[] = [];
  const createdAliases: string[] = [];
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

  async function createAlias(prefix: string, targets: AliasTarget[]) {
    const alias = `${prefix}-${randomUUID().slice(0, 8)}`;
    createdAliases.push(alias);
    await db.insert(modelAliases).values({
      alias,
      targets,
      ttftTimeoutMs: 5000,
      isActive: true,
    });
    return alias;
  }

  async function startLocalGateway() {
    const config = loadConfig();
    const redis = createRedisClient(REDIS_URL);
    const app = createGatewayApp({
      config,
      postgres: pool,
      redis,
      db,
    });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    await new Promise<void>((resolve) => server.once("listening", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }
    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      redis.disconnect();
    });
    return `http://127.0.0.1:${address.port}`;
  }

  afterAll(async () => {
    await Promise.allSettled(cleanups.map((fn) => fn()));
    if (createdCacheKeys.length > 0) {
      await sharedRedis.del(...createdCacheKeys);
    }
    for (const id of createdKeyIds) {
      await sharedRedis.del(`gw:rl:rpm:${id}`, `gw:rl:tpm:${id}`, `gw:rl:usd:${id}`);
    }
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

  it("exposes X-Gateway-Cache, X-Gateway-Provider, X-Gateway-Fallback-Count, X-Gateway-Trace-Id, and CORS headers on JSON & SSE (MISS, HIT, and Failover)", async () => {
    const gatewayUrl = await startLocalGateway();
    const { rawKey } = await issueKey("playground-headers");
    const uniquePrompt = `Playground header check ${randomUUID()}`;

    const jsonPayload = {
      model: "fast",
      temperature: 0,
      stream: false,
      messages: [{ role: "user", content: uniquePrompt }],
    };
    createdCacheKeys.push(buildPromptCacheKey({ modelAlias: "fast", request: jsonPayload }));

    // 1. Non-streaming MISS
    const jsonMiss = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Origin: "http://localhost:3000",
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Header contract JSON",
      },
      body: JSON.stringify(jsonPayload),
    });

    expect(jsonMiss.status).toBe(200);
    expect(jsonMiss.headers.get("x-gateway-cache")).toBe("MISS");
    expect(jsonMiss.headers.get("x-gateway-provider")).toBe("mock");
    expect(jsonMiss.headers.get("x-gateway-fallback-count")).toBe("0");
    expect(jsonMiss.headers.get("x-gateway-trace-id")).toMatch(/^[0-9a-f]{32}$/);
    const exposeHeaders = jsonMiss.headers.get("access-control-expose-headers")?.toLowerCase() ?? "";
    expect(exposeHeaders).toContain("x-gateway-cache");
    expect(exposeHeaders).toContain("x-gateway-provider");
    expect(exposeHeaders).toContain("x-gateway-fallback-count");
    expect(exposeHeaders).toContain("x-gateway-trace-id");
    await jsonMiss.json();

    // 2. Non-streaming HIT
    const jsonHit = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify(jsonPayload),
    });
    expect(jsonHit.status).toBe(200);
    expect(jsonHit.headers.get("x-gateway-cache")).toBe("HIT");
    expect(jsonHit.headers.get("x-gateway-provider")).toBe("mock");
    expect(jsonHit.headers.get("x-gateway-fallback-count")).toBe("0");
    expect(jsonHit.headers.get("x-gateway-trace-id")).toMatch(/^[0-9a-f]{32}$/);
    await jsonHit.json();

    // 3. Streaming MISS & HIT
    const ssePayload = {
      model: "fast",
      temperature: 0,
      stream: true,
      messages: [{ role: "user", content: `${uniquePrompt} stream` }],
    };
    createdCacheKeys.push(buildPromptCacheKey({ modelAlias: "fast", request: ssePayload }));

    const sseMiss = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Header contract SSE",
      },
      body: JSON.stringify(ssePayload),
    });
    expect(sseMiss.status).toBe(200);
    expect(sseMiss.headers.get("content-type")).toContain("text/event-stream");
    expect(sseMiss.headers.get("x-gateway-cache")).toBe("MISS");
    expect(sseMiss.headers.get("x-gateway-provider")).toBe("mock");
    expect(sseMiss.headers.get("x-gateway-fallback-count")).toBe("0");
    expect(sseMiss.headers.get("x-gateway-trace-id")).toMatch(/^[0-9a-f]{32}$/);
    await readSseBodyText(sseMiss);

    const sseHit = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify(ssePayload),
    });
    expect(sseHit.status).toBe(200);
    expect(sseHit.headers.get("content-type")).toContain("text/event-stream");
    expect(sseHit.headers.get("x-gateway-cache")).toBe("HIT");
    expect(sseHit.headers.get("x-gateway-provider")).toBe("mock");
    expect(sseHit.headers.get("x-gateway-fallback-count")).toBe("0");
    expect(sseHit.headers.get("x-gateway-trace-id")).toMatch(/^[0-9a-f]{32}$/);
    await readSseBodyText(sseHit);

    // 4. Mock -> Mock fallback succeeds cleanly when primary 429 is simulated
    const chainAlias = await createAlias("pg-mock-chain", [
      { provider: "mock", model: "mock-primary" },
      { provider: "mock", model: "mock-fallback" },
    ]);
    const failoverRes = await fetch(`${gatewayUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
        "x-mock-status": "429",
        "x-mock-retry-after": "1",
      },
      body: JSON.stringify({
        model: chainAlias,
        stream: false,
        messages: [{ role: "user", content: "Simulate primary 429 failover" }],
      }),
    });
    expect(failoverRes.status).toBe(200);
    expect(failoverRes.headers.get("x-gateway-provider")).toBe("mock");
    expect(failoverRes.headers.get("x-gateway-fallback-count")).toBe("1");
    expect(failoverRes.headers.get("x-gateway-trace-id")).toMatch(/^[0-9a-f]{32}$/);
    const failoverBody = (await failoverRes.json()) as { model: string };
    expect(failoverBody.model).toBe("mock-fallback");
  });

  it("serves /playground and proxies streaming/non-streaming chat + 429 Retry-After via /api/playground/chat on the live stack", async () => {
    const pageRes = await fetch(`${ADMIN_UI_URL}/playground`);
    expect(pageRes.status).toBe(200);

    const { rawKey } = await issueKey("live-playground-proxy", { rpmLimit: 2 });

    // 1. Streaming SSE via Next.js proxy
    const ssePrompt = `Live proxy SSE ${randomUUID()}`;
    const sseRes = await fetch(`${ADMIN_UI_URL}/api/playground/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
        "x-mock-response": "Proxy SSE response",
      },
      body: JSON.stringify({
        model: "fast",
        temperature: 0,
        stream: true,
        messages: [{ role: "user", content: ssePrompt }],
      }),
    });
    createdCacheKeys.push(
      buildPromptCacheKey({
        modelAlias: "fast",
        request: {
          model: "fast",
          temperature: 0,
          stream: true,
          messages: [{ role: "user", content: ssePrompt }],
        },
      }),
    );

    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.headers.get("x-gateway-cache")).toBe("MISS");
    expect(sseRes.headers.get("x-gateway-provider")).toBe("mock");
    expect(sseRes.headers.get("x-gateway-fallback-count")).toBe("0");
    expect(sseRes.headers.get("x-gateway-trace-id")).toMatch(/^[0-9a-f]{32}$/);
    const sseText = await readSseBodyText(sseRes);
    expect(extractSseDeltaContent(sseText)).toBe("Proxy SSE response");
    expect(sseText).toContain("data: [DONE]");

    // 2. Second request hits cache via proxy
    const sseHitRes = await fetch(`${ADMIN_UI_URL}/api/playground/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        temperature: 0,
        stream: true,
        messages: [{ role: "user", content: ssePrompt }],
      }),
    });
    expect(sseHitRes.status).toBe(200);
    expect(sseHitRes.headers.get("x-gateway-cache")).toBe("HIT");
    await readSseBodyText(sseHitRes);

    // 3. Exceed RPM limit (rpmLimit: 2; 2nd non-cache request hits RPM=2, 3rd returns 429)
    const secondMiss = await fetch(`${ADMIN_UI_URL}/api/playground/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        temperature: 0.7,
        stream: false,
        messages: [{ role: "user", content: "Second RPM request" }],
      }),
    });
    expect(secondMiss.status).toBe(200);
    await secondMiss.json();

    const rateLimited = await fetch(`${ADMIN_UI_URL}/api/playground/chat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        temperature: 0.7,
        stream: false,
        messages: [{ role: "user", content: "Third RPM request should 429" }],
      }),
    });
    expect(rateLimited.status).toBe(429);
    expect(rateLimited.headers.get("retry-after")).toBeTruthy();
    expect(rateLimited.headers.get("x-gateway-trace-id")).toMatch(/^[0-9a-f]{32}$/);
    const rateLimitBody = (await rateLimited.json()) as { error: { code: string } };
    expect(rateLimitBody.error.code).toBe("rpm_limit_exceeded");

    // Also verify gateway direct health check is up
    const healthRes = await fetch(`${GATEWAY_URL}/health`);
    expect(healthRes.status).toBe(200);
  });
});

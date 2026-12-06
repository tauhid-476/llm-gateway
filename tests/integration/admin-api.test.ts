import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { eq, inArray } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import { loadConfig } from "../../apps/gateway/src/config.js";
import {
  createDb,
  createPostgresPool,
  modelAliases,
  virtualKeys,
} from "../../apps/gateway/src/db.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";
const ADMIN_UI_URL = process.env.ADMIN_UI_URL ?? "http://localhost:3000";
const ADMIN_API_KEY = process.env.ADMIN_API_KEY ?? "gw-admin-dev-secret";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5435/llm_gateway";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6380";

describe("Admin REST API, Key Lifecycle, Budgets & Policy Persistence", () => {
  const pool = createPostgresPool(DATABASE_URL);
  const db = createDb(pool);
  const createdKeyIds: string[] = [];
  const createdAliasNames: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  afterAll(async () => {
    await Promise.allSettled(cleanups.map((fn) => fn()));

    if (createdKeyIds.length > 0) {
      await db.delete(virtualKeys).where(inArray(virtualKeys.id, createdKeyIds));
    }
    if (createdAliasNames.length > 0) {
      await db.delete(modelAliases).where(inArray(modelAliases.alias, createdAliasNames));
    }
    await pool.end();
  });

  it("enforces static ADMIN_API_KEY across admin endpoints with 401 Unauthorized", async () => {
    const protectedEndpoints = [
      { method: "GET", path: "/admin/session" },
      { method: "GET", path: "/admin/keys" },
      { method: "POST", path: "/admin/keys" },
      { method: "GET", path: "/admin/policies" },
      { method: "GET", path: "/admin/providers" },
    ];

    for (const endpoint of protectedEndpoints) {
      const missingRes = await fetch(`${GATEWAY_URL}${endpoint.path}`, {
        method: endpoint.method,
      });
      expect(missingRes.status).toBe(401);
      expect(missingRes.headers.get("www-authenticate")).toBe("Bearer");

      const wrongBearerRes = await fetch(`${GATEWAY_URL}${endpoint.path}`, {
        method: endpoint.method,
        headers: {
          Authorization: "Bearer wrong-admin-secret",
        },
      });
      expect(wrongBearerRes.status).toBe(401);

      const wrongHeaderRes = await fetch(`${GATEWAY_URL}${endpoint.path}`, {
        method: endpoint.method,
        headers: {
          "x-admin-api-key": "wrong-admin-secret",
        },
      });
      expect(wrongHeaderRes.status).toBe(401);
    }

    const malformedRes = await fetch(`${GATEWAY_URL}/admin/keys`, {
      method: "GET",
      headers: {
        Authorization: "Basic dXNlcjpwYXNz",
      },
    });
    expect(malformedRes.status).toBe(401);

    // Valid Bearer and x-admin-api-key credentials succeed
    const okBearerRes = await fetch(`${GATEWAY_URL}/admin/session`, {
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    });
    expect(okBearerRes.status).toBe(200);
    expect(await okBearerRes.json()).toEqual({ ok: true });

    const okHeaderRes = await fetch(`${GATEWAY_URL}/admin/providers`, {
      headers: { "x-admin-api-key": ADMIN_API_KEY },
    });
    expect(okHeaderRes.status).toBe(200);
    const providersBody = (await okHeaderRes.json()) as {
      providers: Array<{ name: string; configured: boolean }>;
    };
    expect(providersBody.providers.some((p) => p.name === "mock" && p.configured)).toBe(true);
  });

  it("fails closed with 401 when ADMIN_API_KEY is not configured on the gateway", async () => {
    const redis = createRedisClient(REDIS_URL);
    const baseConfig = loadConfig(process.env);
    const app = createGatewayApp({
      config: {
        ...baseConfig,
        adminApiKey: undefined,
      },
      postgres: pool,
      redis,
    });

    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
      async () => {
        await redis.quit();
      },
    );

    await new Promise<void>((resolve) => {
      server.once("listening", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected ephemeral TCP port");
    }

    const res = await fetch(`http://127.0.0.1:${address.port}/admin/keys`, {
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    });
    expect(res.status).toBe(401);
  });

  it("creates virtual keys once, lists masked prefixes, and revokes keys so /v1/chat/completions immediately fails", async () => {
    const createRes = await fetch(`${GATEWAY_URL}/admin/keys`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: `admin-test-${randomUUID().slice(0, 8)}`,
        rpmLimit: 20,
        tpmLimit: 10000,
        usdBudgetLimit: "2.50",
      }),
    });

    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as {
      rawKey: string;
      key: Record<string, unknown> & {
        id: string;
        name: string;
        keyPrefix: string;
        maskedKey: string;
        status: string;
        rpmLimit: number | null;
        tpmLimit: number | null;
        usdBudgetLimit: string | null;
      };
    };

    createdKeyIds.push(createBody.key.id);

    expect(createBody.rawKey).toMatch(/^sk-gw-[0-9a-f]{8}_[A-Za-z0-9_-]+$/);
    expect(createBody.rawKey.startsWith(`${createBody.key.keyPrefix}_`)).toBe(true);
    expect(createBody.key).not.toHaveProperty("keyHash");
    expect(createBody.key.maskedKey).toBe(`${createBody.key.keyPrefix}_••••••••`);
    expect(createBody.key.status).toBe("active");
    expect(createBody.key.rpmLimit).toBe(20);
    expect(createBody.key.tpmLimit).toBe(10000);
    expect(Number(createBody.key.usdBudgetLimit)).toBe(2.5);

    // Listing returns masked prefix and never leaks rawKey or keyHash
    const listRes = await fetch(`${GATEWAY_URL}/admin/keys`, {
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      keys: Array<Record<string, unknown> & { id: string; maskedKey: string }>;
    };
    const listed = listBody.keys.find((k) => k.id === createBody.key.id);
    expect(listed).toBeDefined();
    expect(listed?.maskedKey).toBe(`${createBody.key.keyPrefix}_••••••••`);
    expect(listed).not.toHaveProperty("rawKey");
    expect(listed).not.toHaveProperty("keyHash");

    // Newly created key authenticates /v1/chat/completions
    const chatOkRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${createBody.rawKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Admin key active test" }],
      }),
    });
    expect(chatOkRes.status).toBe(200);

    // Revoke via Admin API
    const revokeRes = await fetch(`${GATEWAY_URL}/admin/keys/${createBody.key.id}/revoke`, {
      method: "POST",
      headers: { Authorization: `Bearer ${ADMIN_API_KEY}` },
    });
    expect(revokeRes.status).toBe(200);
    const revokeBody = (await revokeRes.json()) as {
      key: { status: string; revokedAt: string | null };
    };
    expect(revokeBody.key.status).toBe("revoked");
    expect(revokeBody.key.revokedAt).not.toBeNull();

    // Revoked key must immediately fail /v1/chat/completions with 401
    const chatRevokedRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${createBody.rawKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Admin key revoked test" }],
      }),
    });
    expect(chatRevokedRes.status).toBe(401);
  });

  it("updates RPM/TPM/USD budgets via Admin API and persists + enforces them", async () => {
    const createRes = await fetch(`${GATEWAY_URL}/admin/keys`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: `budget-key-${randomUUID().slice(0, 8)}`,
        rpmLimit: 50,
        tpmLimit: 50000,
        usdBudgetLimit: "10.00",
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      rawKey: string;
      key: { id: string };
    };
    createdKeyIds.push(created.key.id);

    // Update budgets to rpmLimit = 1, tpmLimit = 2000, usdBudgetLimit = "1.25"
    const patchRes = await fetch(`${GATEWAY_URL}/admin/keys/${created.key.id}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: "budget-key-updated",
        rpmLimit: 1,
        tpmLimit: 2000,
        usdBudgetLimit: "1.25",
      }),
    });
    expect(patchRes.status).toBe(200);
    const patchBody = (await patchRes.json()) as {
      key: {
        name: string;
        rpmLimit: number | null;
        tpmLimit: number | null;
        usdBudgetLimit: string | null;
      };
    };
    expect(patchBody.key.name).toBe("budget-key-updated");
    expect(patchBody.key.rpmLimit).toBe(1);
    expect(patchBody.key.tpmLimit).toBe(2000);
    expect(Number(patchBody.key.usdBudgetLimit)).toBe(1.25);

    // Confirm persistence directly in PostgreSQL
    const [persisted] = await db
      .select()
      .from(virtualKeys)
      .where(eq(virtualKeys.id, created.key.id))
      .limit(1);
    expect(persisted?.name).toBe("budget-key-updated");
    expect(persisted?.rpmLimit).toBe(1);
    expect(persisted?.tpmLimit).toBe(2000);
    expect(Number(persisted?.usdBudgetLimit)).toBe(1.25);

    // Confirm updated RPM=1 limit is enforced immediately on /v1/chat/completions
    const firstChat = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${created.rawKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "First request within RPM=1" }],
      }),
    });
    expect(firstChat.status).toBe(200);

    const secondChat = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${created.rawKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Second request exceeds RPM=1" }],
      }),
    });
    expect(secondChat.status).toBe(429);
  });

  it("creates, reads, updates, and enforces model alias routing/fallback policies", async () => {
    const aliasName = `admin-policy-${randomUUID().slice(0, 8)}`;
    createdAliasNames.push(aliasName);

    // Issue a virtual key to exercise the policy via /v1/chat/completions
    const keyRes = await fetch(`${GATEWAY_URL}/admin/keys`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ name: "policy-test-caller" }),
    });
    expect(keyRes.status).toBe(201);
    const { rawKey, key } = (await keyRes.json()) as {
      rawKey: string;
      key: { id: string };
    };
    createdKeyIds.push(key.id);

    // Create routing policy targeting mock-fast
    const createPolicyRes = await fetch(`${GATEWAY_URL}/admin/policies`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        alias: aliasName,
        targets: [{ provider: "mock", model: "mock-fast" }],
        ttftTimeoutMs: 4000,
        isActive: true,
        description: "Integration test policy",
      }),
    });
    expect(createPolicyRes.status).toBe(201);

    const chatInitial = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawKey}`,
        "Content-Type": "application/json",
        "x-gateway-no-cache": "true",
      },
      body: JSON.stringify({
        model: aliasName,
        messages: [{ role: "user", content: `Route check 1 (${randomUUID()})` }],
      }),
    });
    expect(chatInitial.status).toBe(200);
    const initialCompletion = (await chatInitial.json()) as { model: string };
    expect(initialCompletion.model).toBe("mock-fast");

    // Update policy via Admin API to route primary to mock-smart with mock-fast fallback
    const updatePolicyRes = await fetch(`${GATEWAY_URL}/admin/policies/${aliasName}`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${ADMIN_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        targets: [
          { provider: "mock", model: "mock-smart" },
          { provider: "mock", model: "mock-fast" },
        ],
        ttftTimeoutMs: 2500,
        description: "Updated fallback chain",
      }),
    });
    expect(updatePolicyRes.status).toBe(200);

    // Verify persistence in PostgreSQL
    const [persistedPolicy] = await db
      .select()
      .from(modelAliases)
      .where(eq(modelAliases.alias, aliasName))
      .limit(1);
    expect(persistedPolicy?.ttftTimeoutMs).toBe(2500);
    expect(persistedPolicy?.targets).toEqual([
      { provider: "mock", model: "mock-smart" },
      { provider: "mock", model: "mock-fast" },
    ]);

    // Verify /v1/chat/completions uses the updated policy immediately
    const chatUpdated = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawKey}`,
        "Content-Type": "application/json",
        "x-gateway-no-cache": "true",
      },
      body: JSON.stringify({
        model: aliasName,
        messages: [{ role: "user", content: `Route check 2 (${randomUUID()})` }],
      }),
    });
    expect(chatUpdated.status).toBe(200);
    const updatedCompletion = (await chatUpdated.json()) as { model: string };
    expect(updatedCompletion.model).toBe("mock-smart");
  });

  it("authenticates and proxies requests through the Next.js Admin UI", async () => {
    const pageRes = await fetch(`${ADMIN_UI_URL}/`);
    expect(pageRes.status).toBe(200);
    const html = await pageRes.text();
    expect(html).toContain("LLM Gateway Admin");

    const unauthProxyRes = await fetch(`${ADMIN_UI_URL}/api/admin/keys`);
    expect(unauthProxyRes.status).toBe(401);

    const badLoginRes = await fetch(`${ADMIN_UI_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: "invalid-key" }),
    });
    expect(badLoginRes.status).toBe(401);

    const goodLoginRes = await fetch(`${ADMIN_UI_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey: ADMIN_API_KEY }),
    });
    expect(goodLoginRes.status).toBe(200);
    const setCookie = goodLoginRes.headers.get("set-cookie");
    expect(setCookie).toContain("llm_gateway_admin_key=");
    const cookiePair = setCookie!.split(";")[0]!;

    const keysViaProxy = await fetch(`${ADMIN_UI_URL}/api/admin/keys`, {
      headers: { Cookie: cookiePair },
    });
    expect(keysViaProxy.status).toBe(200);
    const keysPayload = (await keysViaProxy.json()) as { keys: unknown[] };
    expect(Array.isArray(keysPayload.keys)).toBe(true);

    const policiesViaProxy = await fetch(`${ADMIN_UI_URL}/api/admin/policies`, {
      headers: { Cookie: cookiePair },
    });
    expect(policiesViaProxy.status).toBe(200);
    const policiesPayload = (await policiesViaProxy.json()) as {
      policies: Array<{ alias: string }>;
    };
    expect(policiesPayload.policies.some((p) => p.alias === "fast")).toBe(true);
  });
});

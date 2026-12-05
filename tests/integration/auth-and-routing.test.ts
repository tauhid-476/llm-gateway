import { randomUUID } from "node:crypto";
import { serve } from "@hono/node-server";
import { eq, inArray } from "drizzle-orm";
import OpenAI from "openai";
import { afterAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import {
  createVirtualKeyRecord,
  hashVirtualKey,
  revokeVirtualKeyById,
  verifyVirtualKey,
} from "../../apps/gateway/src/auth/virtual-keys.js";
import { loadConfig } from "../../apps/gateway/src/config.js";
import {
  createDb,
  createPostgresPool,
  modelAliases,
  virtualKeys,
} from "../../apps/gateway/src/db.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5435/llm_gateway";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6380";

describe("Virtual API Key Auth & Logical Model Alias Routing", () => {
  const pool = createPostgresPool(DATABASE_URL);
  const db = createDb(pool);
  const createdKeyIds: string[] = [];
  const createdAliasNames: string[] = [];
  const cleanups: Array<() => Promise<void>> = [];

  async function issueKey(name: string) {
    const created = await createVirtualKeyRecord(db, { name });
    createdKeyIds.push(created.record.id);
    return created;
  }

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

  it("persists virtual keys as salted hashes with a non-secret prefix and active/revoked status", async () => {
    const { record, rawKey } = await issueKey("schema-verification-key");

    expect(record.status).toBe("active");
    expect(record.revokedAt).toBeNull();
    expect(rawKey.startsWith(`${record.keyPrefix}_`)).toBe(true);
    expect(record.keyHash).not.toBe(rawKey);
    expect(record.keyHash).not.toContain(rawKey);
    expect(record.keyHash).toMatch(/^[0-9a-f]{32}:[0-9a-f]{64}$/);
    expect(verifyVirtualKey(rawKey, record.keyHash)).toBe(true);

    // Salted hashes for identical inputs must differ.
    expect(hashVirtualKey(rawKey)).not.toBe(hashVirtualKey(rawKey));

    const [persisted] = await db
      .select()
      .from(virtualKeys)
      .where(eq(virtualKeys.id, record.id))
      .limit(1);

    expect(persisted?.keyPrefix).toBe(record.keyPrefix);
    expect(persisted?.keyHash).toBe(record.keyHash);
    expect(persisted?.status).toBe("active");

    const revoked = await revokeVirtualKeyById(db, record.id);
    expect(revoked?.status).toBe("revoked");
    expect(revoked?.revokedAt).toBeInstanceOf(Date);
  });

  it("rejects missing, malformed, invalid, tampered, and revoked Bearer keys with 401", async () => {
    const { record, rawKey } = await issueKey("auth-rejection-tests");

    // 1. Missing Authorization header
    const missingRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });
    expect(missingRes.status).toBe(401);
    expect(missingRes.headers.get("www-authenticate")).toBe("Bearer");

    // 2. Malformed Authorization header
    for (const badHeader of ["Basic dXNlcjpwYXNz", "Bearer", "Bearer   ", "Token sk-gw-123_abc"]) {
      const malformedRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: badHeader,
        },
        body: JSON.stringify({
          model: "fast",
          messages: [{ role: "user", content: "Hello" }],
        }),
      });
      expect(malformedRes.status).toBe(401);
      const errBody = (await malformedRes.json()) as { error: { type: string; code: string } };
      expect(errBody.error.type).toBe("invalid_request_error");
    }

    // 3. Non-existent key
    const unknownRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sk-gw-deadbeef_nonexistentsecretvalue1234",
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });
    expect(unknownRes.status).toBe(401);
    const unknownErr = (await unknownRes.json()) as { error: { code: string } };
    expect(unknownErr.error.code).toBe("invalid_api_key");

    // 4. Tampered secret for a real key prefix
    const tamperedRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${record.keyPrefix}_tamperedsecretvalue`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });
    expect(tamperedRes.status).toBe(401);

    // 5. Revoked key
    await revokeVirtualKeyById(db, record.id);
    const revokedRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Hello" }],
      }),
    });
    expect(revokedRes.status).toBe(401);
  });

  it("never exposes upstream provider keys or virtual key secrets in responses, headers, or error payloads", async () => {
    const { record, rawKey } = await issueKey("secret-isolation-key");
    const realOpenAiKey = "sk-proj-real-openai-secret-do-not-leak-98765";
    const realGeminiKey = "AIza-real-gemini-secret-do-not-leak-54321";

    let capturedUpstreamHeaders: Headers | null = null;
    const spyFetch: typeof fetch = async (input, init) => {
      capturedUpstreamHeaders = new Headers(init?.headers);
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("trigger-error")) {
        throw new Error(`Upstream failed using ${realOpenAiKey} and ${realGeminiKey}`);
      }
      return new Response(
        JSON.stringify({
          id: "chatcmpl-spy-1",
          object: "chat.completion",
          created: 1700000000,
          model: "mock-fast",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "Safe response" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    };

    const config = {
      ...loadConfig(),
      openaiApiKey: realOpenAiKey,
      geminiApiKey: realGeminiKey,
    };
    const redis = createRedisClient(REDIS_URL);
    const app = createGatewayApp({ config, postgres: pool, redis, db, fetchImpl: spyFetch });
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

    const baseUrl = `http://127.0.0.1:${address.port}`;

    // Verify normal response does not leak secrets and upstream never receives the virtual key
    const okRes = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Check secret isolation" }],
      }),
    });

    expect(okRes.status).toBe(200);
    const okText = await okRes.text();
    const okHeadersText = JSON.stringify(Object.fromEntries(okRes.headers.entries()));

    expect(capturedUpstreamHeaders).not.toBeNull();
    expect(capturedUpstreamHeaders!.get("authorization")).toBeNull();
    expect(JSON.stringify(Object.fromEntries(capturedUpstreamHeaders!.entries()))).not.toContain(
      rawKey,
    );

    for (const secret of [realOpenAiKey, realGeminiKey, rawKey, record.keyHash]) {
      expect(okText).not.toContain(secret);
      expect(okHeadersText).not.toContain(secret);
    }

    // Verify error payloads sanitize configured upstream secrets even if thrown internally
    const failingApp = createGatewayApp({
      config: { ...config, mockLlmBaseUrl: "http://trigger-error.invalid" },
      postgres: pool,
      redis,
      db,
      fetchImpl: spyFetch,
    });
    const failingRes = await failingApp.request("/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Trigger error" }],
      }),
    });

    expect(failingRes.status).toBe(502);
    const failText = await failingRes.text();
    const failHeadersText = JSON.stringify(Object.fromEntries(failingRes.headers.entries()));
    for (const secret of [realOpenAiKey, realGeminiKey, rawKey, record.keyHash]) {
      expect(failText).not.toContain(secret);
      expect(failHeadersText).not.toContain(secret);
    }
  });

  it("resolves logical model aliases to configured upstream models and rejects unknown/inactive aliases", async () => {
    const { rawKey } = await issueKey("alias-routing-key");

    // 1. Default 'fast' and 'smart' aliases
    const fastRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "fast",
        messages: [{ role: "user", content: "Route fast" }],
      }),
    });
    expect(fastRes.status).toBe(200);
    const fastBody = (await fastRes.json()) as {
      model: string;
      choices: Array<{ message: { content: string } }>;
    };
    expect(fastBody.model).toBe("mock-fast");
    expect(fastBody.choices[0]?.message.content).toContain("mock-fast");

    const smartRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "smart",
        messages: [{ role: "user", content: "Route smart" }],
      }),
    });
    expect(smartRes.status).toBe(200);
    const smartBody = (await smartRes.json()) as { model: string };
    expect(smartBody.model).toBe("mock-smart");

    // 2. Dynamic custom alias persisted in PostgreSQL
    const customAlias = `custom-alias-${randomUUID().slice(0, 8)}`;
    createdAliasNames.push(customAlias);

    await db.insert(modelAliases).values({
      alias: customAlias,
      targets: [{ provider: "mock", model: "mock-custom-v2" }],
      ttftTimeoutMs: 4000,
      isActive: true,
    });

    const customRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: customAlias,
        messages: [{ role: "user", content: "Route custom" }],
      }),
    });
    expect(customRes.status).toBe(200);
    const customBody = (await customRes.json()) as { model: string };
    expect(customBody.model).toBe("mock-custom-v2");

    // 3. Deactivated alias returns 404
    await db
      .update(modelAliases)
      .set({ isActive: false })
      .where(eq(modelAliases.alias, customAlias));

    const inactiveRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: customAlias,
        messages: [{ role: "user", content: "Route inactive" }],
      }),
    });
    expect(inactiveRes.status).toBe(404);
    const inactiveErr = (await inactiveRes.json()) as {
      error: { type: string; code: string; param: string | null };
    };
    expect(inactiveErr.error.type).toBe("invalid_request_error");
    expect(inactiveErr.error.code).toBe("model_not_found");
    expect(inactiveErr.error.param).toBe("model");

    // 4. Unknown alias returns 404
    const unknownRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        model: "does-not-exist",
        messages: [{ role: "user", content: "Unknown alias" }],
      }),
    });
    expect(unknownRes.status).toBe(404);
    const unknownErr = (await unknownRes.json()) as {
      error: { type: string; code: string };
    };
    expect(unknownErr.error.type).toBe("invalid_request_error");
    expect(unknownErr.error.code).toBe("model_not_found");

    // 5. Missing model field returns 400
    const missingModelRes = await fetch(`${GATEWAY_URL}/v1/chat/completions`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${rawKey}`,
      },
      body: JSON.stringify({
        messages: [{ role: "user", content: "No model field" }],
      }),
    });
    expect(missingModelRes.status).toBe(400);
    const missingModelErr = (await missingModelRes.json()) as {
      error: { type: string; code: string };
    };
    expect(missingModelErr.error.type).toBe("invalid_request_error");
    expect(missingModelErr.error.code).toBe("invalid_model");
  });

  it("works end-to-end with the official OpenAI SDK for valid keys and fails cleanly for invalid/revoked keys", async () => {
    const { record, rawKey } = await issueKey("openai-sdk-e2e");

    const client = new OpenAI({
      baseURL: `${GATEWAY_URL}/v1`,
      apiKey: rawKey,
      maxRetries: 0,
    });

    const completion = await client.chat.completions.create({
      model: "fast",
      messages: [{ role: "user", content: "Hello from official OpenAI SDK!" }],
    });

    expect(completion.id).toMatch(/^chatcmpl-/);
    expect(completion.model).toBe("mock-fast");
    expect(completion.choices[0]?.message.content).toContain("Hello from official OpenAI SDK!");

    // Unknown alias via OpenAI SDK raises NotFoundError (404)
    await expect(
      client.chat.completions.create({
        model: "unknown-sdk-alias",
        messages: [{ role: "user", content: "Should fail" }],
      }),
    ).rejects.toMatchObject({
      status: 404,
      code: "model_not_found",
    });

    // Invalid key via OpenAI SDK raises AuthenticationError (401)
    const invalidClient = new OpenAI({
      baseURL: `${GATEWAY_URL}/v1`,
      apiKey: "sk-gw-00000000_invalidkey",
      maxRetries: 0,
    });

    await expect(
      invalidClient.chat.completions.create({
        model: "fast",
        messages: [{ role: "user", content: "Should fail auth" }],
      }),
    ).rejects.toBeInstanceOf(OpenAI.AuthenticationError);

    // Revoking the previously valid key immediately causes AuthenticationError (401)
    await revokeVirtualKeyById(db, record.id);

    await expect(
      client.chat.completions.create({
        model: "fast",
        messages: [{ role: "user", content: "Should fail after revocation" }],
      }),
    ).rejects.toBeInstanceOf(OpenAI.AuthenticationError);
  });
});

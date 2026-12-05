import { createServer } from "node:net";
import { serve } from "@hono/node-server";
import { afterAll, describe, expect, it } from "vitest";
import { createGatewayApp } from "../../apps/gateway/src/app.js";
import { loadConfig } from "../../apps/gateway/src/config.js";
import { createPostgresPool } from "../../apps/gateway/src/db.js";
import { createRedisClient } from "../../apps/gateway/src/redis.js";

const GATEWAY_URL = process.env.GATEWAY_URL ?? "http://localhost:8080";
const DATABASE_URL =
  process.env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5435/llm_gateway";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6380";

async function getUnusedPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        reject(new Error("Failed to determine unused port"));
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

describe("GET /health", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterAll(async () => {
    await Promise.allSettled(cleanups.map((fn) => fn()));
  });

  it("returns 200 OK against the live gateway when PostgreSQL and Redis are reachable", async () => {
    const response = await fetch(`${GATEWAY_URL}/health`);
    expect(response.status).toBe(200);

    const body = (await response.json()) as {
      status: string;
      dependencies: {
        postgres: { status: string; latencyMs: number };
        redis: { status: string; latencyMs: number };
      };
    };

    expect(body.status).toBe("ok");
    expect(body.dependencies.postgres.status).toBe("ok");
    expect(body.dependencies.postgres.latencyMs).toBeGreaterThanOrEqual(0);
    expect(body.dependencies.redis.status).toBe("ok");
    expect(body.dependencies.redis.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("returns non-200 (503) when PostgreSQL is unreachable", async () => {
    const deadPort = await getUnusedPort();
    const config = {
      ...loadConfig(),
      healthCheckTimeoutMs: 400,
    };
    const postgres = createPostgresPool(`postgres://gateway:gateway@127.0.0.1:${deadPort}/llm_gateway`);
    const redis = createRedisClient(REDIS_URL);

    const app = createGatewayApp({ config, postgres, redis });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });

    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await postgres.end();
      redis.disconnect();
    });

    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    expect(response.status).toBe(503);

    const body = (await response.json()) as {
      status: string;
      dependencies: {
        postgres: { status: string };
        redis: { status: string };
      };
    };

    expect(body.status).toBe("unhealthy");
    expect(body.dependencies.postgres.status).toBe("error");
    expect(body.dependencies.redis.status).toBe("ok");
  });

  it("returns non-200 (503) when Redis is unreachable", async () => {
    const deadPort = await getUnusedPort();
    const config = {
      ...loadConfig(),
      healthCheckTimeoutMs: 400,
    };
    const postgres = createPostgresPool(DATABASE_URL);
    const redis = createRedisClient(`redis://127.0.0.1:${deadPort}`);

    const app = createGatewayApp({ config, postgres, redis });
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" });

    cleanups.push(async () => {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await postgres.end();
      redis.disconnect();
    });

    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Expected TCP address");
    }

    const response = await fetch(`http://127.0.0.1:${address.port}/health`);
    expect(response.status).toBe(503);

    const body = (await response.json()) as {
      status: string;
      dependencies: {
        postgres: { status: string };
        redis: { status: string };
      };
    };

    expect(body.status).toBe("unhealthy");
    expect(body.dependencies.postgres.status).toBe("ok");
    expect(body.dependencies.redis.status).toBe("error");
  });
});

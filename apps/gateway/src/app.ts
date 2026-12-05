import { Hono } from "hono";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { GatewayConfig } from "./config.js";
import { createChatCompletionsHandler } from "./routes/chat.js";
import { createHealthHandler } from "./routes/health.js";

export interface GatewayAppDependencies {
  config: GatewayConfig;
  postgres: Pick<Pool, "query">;
  redis: Pick<Redis, "ping" | "status">;
  fetchImpl?: typeof fetch;
}

export function createGatewayApp(deps: GatewayAppDependencies): Hono {
  const app = new Hono();

  app.get(
    "/health",
    createHealthHandler({
      postgres: deps.postgres,
      redis: deps.redis,
      timeoutMs: deps.config.healthCheckTimeoutMs,
    }),
  );

  app.post(
    "/v1/chat/completions",
    createChatCompletionsHandler({
      mockLlmBaseUrl: deps.config.mockLlmBaseUrl,
      upstreamTimeoutMs: deps.config.upstreamTimeoutMs,
      fetchImpl: deps.fetchImpl,
    }),
  );

  return app;
}

import { Hono } from "hono";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import type { GatewayConfig } from "./config.js";
import { createDb, type GatewayDatabase } from "./db.js";
import { createVirtualKeyAuthMiddleware, type GatewayAuthVariables } from "./middleware/auth.js";
import { createProviderRegistry, type ProviderRegistry } from "./providers/index.js";
import { createChatCompletionsHandler, type StreamCompletionEvent } from "./routes/chat.js";
import { createHealthHandler } from "./routes/health.js";

export interface GatewayAppDependencies {
  config: GatewayConfig;
  postgres: Pool;
  redis: Pick<Redis, "ping" | "status">;
  db?: GatewayDatabase;
  providers?: ProviderRegistry;
  fetchImpl?: typeof fetch;
  onStreamComplete?: (event: StreamCompletionEvent) => void | Promise<void>;
}

export function createGatewayApp(deps: GatewayAppDependencies): Hono<{
  Variables: GatewayAuthVariables;
}> {
  const app = new Hono<{ Variables: GatewayAuthVariables }>();
  const db = deps.db ?? createDb(deps.postgres);
  const providers =
    deps.providers ??
    createProviderRegistry({
      config: deps.config,
      fetchImpl: deps.fetchImpl,
    });

  app.get(
    "/health",
    createHealthHandler({
      postgres: deps.postgres,
      redis: deps.redis,
      timeoutMs: deps.config.healthCheckTimeoutMs,
    }),
  );

  app.use("/v1/chat/completions", createVirtualKeyAuthMiddleware(db));

  app.post(
    "/v1/chat/completions",
    createChatCompletionsHandler({
      db,
      providers,
      upstreamTimeoutMs: deps.config.upstreamTimeoutMs,
      upstreamSecrets: [deps.config.openaiApiKey, deps.config.geminiApiKey],
      fetchImpl: deps.fetchImpl,
      onStreamComplete: deps.onStreamComplete,
    }),
  );

  return app;
}

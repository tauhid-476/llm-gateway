import { Hono } from "hono";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { createRedisPromptCache, type PromptCache } from "./cache/index.js";
import type { GatewayConfig } from "./config.js";
import { createDb, type GatewayDatabase } from "./db.js";
import { createPostgresRequestLogger, type RequestLogger } from "./logging/index.js";
import { createVirtualKeyAuthMiddleware, type GatewayAuthVariables } from "./middleware/auth.js";
import { createProviderRegistry, type ProviderRegistry } from "./providers/index.js";
import {
  createRedisRateLimiter,
  type ModelPricing,
  type RateLimitReconciliationResult,
  type RedisRateLimiter,
} from "./ratelimit/index.js";
import {
  createCircuitBreakerRegistry,
  type CircuitBreakerRegistry,
  type CircuitStateChangeEvent,
} from "./resilience/index.js";
import { createChatCompletionsHandler, type StreamCompletionEvent } from "./routes/chat.js";
import { createHealthHandler } from "./routes/health.js";

export interface GatewayAppDependencies {
  config: GatewayConfig;
  postgres: Pool;
  redis: Pick<Redis, "ping" | "status" | "eval" | "evalsha" | "get" | "set" | "hgetall">;
  db?: GatewayDatabase;
  providers?: ProviderRegistry;
  rateLimiter?: RedisRateLimiter;
  promptCache?: PromptCache;
  circuitBreakers?: CircuitBreakerRegistry;
  requestLogger?: RequestLogger;
  pricingOverrides?: Record<string, ModelPricing>;
  fetchImpl?: typeof fetch;
  onStreamComplete?: (event: StreamCompletionEvent) => void | Promise<void>;
  onRateLimitReconcile?: (event: RateLimitReconciliationResult) => void | Promise<void>;
  onCircuitStateChange?: (event: CircuitStateChangeEvent) => void;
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
  const rateLimiter =
    deps.rateLimiter ??
    createRedisRateLimiter({
      redis: deps.redis,
      windowSeconds: deps.config.rateLimitWindowSeconds,
      onReconcile: deps.onRateLimitReconcile,
    });
  const promptCache =
    deps.promptCache ??
    createRedisPromptCache({
      redis: deps.redis,
      ttlSeconds: deps.config.promptCacheTtlSeconds,
    });
  const circuitBreakers =
    deps.circuitBreakers ??
    createCircuitBreakerRegistry({
      windowMs: deps.config.circuitBreakerWindowMs,
      minimumRequests: deps.config.circuitBreakerMinimumRequests,
      failureRateThreshold: deps.config.circuitBreakerFailureRateThreshold,
      consecutiveFailureThreshold: deps.config.circuitBreakerConsecutiveFailureThreshold,
      cooldownMs: deps.config.circuitBreakerCooldownMs,
      halfOpenMaxProbes: deps.config.circuitBreakerHalfOpenMaxProbes,
      halfOpenSuccessThreshold: deps.config.circuitBreakerHalfOpenSuccessThreshold,
      onStateChange: deps.onCircuitStateChange,
    });
  const requestLogger =
    deps.requestLogger ??
    createPostgresRequestLogger({
      db,
      batchSize: deps.config.requestLogBatchSize,
      flushIntervalMs: deps.config.requestLogFlushIntervalMs,
      maxBufferSize: deps.config.requestLogMaxBufferSize,
    });

  app.get(
    "/health",
    createHealthHandler({
      postgres: deps.postgres,
      redis: deps.redis,
      timeoutMs: deps.config.healthCheckTimeoutMs,
    }),
  );

  app.use(
    "/v1/chat/completions",
    createVirtualKeyAuthMiddleware(db, {
      requestLogger,
    }),
  );

  app.post(
    "/v1/chat/completions",
    createChatCompletionsHandler({
      db,
      providers,
      circuitBreakers,
      upstreamTimeoutMs: deps.config.upstreamTimeoutMs,
      defaultMaxTokens: deps.config.defaultMaxTokens,
      rateLimiter,
      promptCache,
      requestLogger,
      pricingOverrides: deps.pricingOverrides,
      upstreamSecrets: [deps.config.openaiApiKey, deps.config.geminiApiKey],
      fetchImpl: deps.fetchImpl,
      onStreamComplete: deps.onStreamComplete,
    }),
  );

  return app;
}

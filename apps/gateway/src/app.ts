import { context, SpanKind, SpanStatusCode, trace } from "@opentelemetry/api";
import type { SpanExporter } from "@opentelemetry/sdk-trace";
import {
  ATTR_HTTP_REQUEST_METHOD,
  ATTR_HTTP_RESPONSE_STATUS_CODE,
  ATTR_URL_PATH,
} from "@opentelemetry/semantic-conventions";
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { Redis } from "ioredis";
import type { Pool } from "pg";
import { createRedisPromptCache, type PromptCache } from "./cache/index.js";
import type { GatewayConfig } from "./config.js";
import { createDb, type GatewayDatabase } from "./db.js";
import { createPostgresRequestLogger, type RequestLogger } from "./logging/index.js";
import { createAdminAuthMiddleware } from "./middleware/admin-auth.js";
import { createVirtualKeyAuthMiddleware, type GatewayAuthVariables } from "./middleware/auth.js";
import {
  createGatewayTelemetry,
  manageSpan,
  type GatewayTelemetry,
} from "./observability/index.js";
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
import { createAdminRoutes } from "./routes/admin.js";
import { createChatCompletionsHandler, type StreamCompletionEvent } from "./routes/chat.js";
import { createHealthHandler } from "./routes/health.js";
import { createMetricsHandler } from "./routes/metrics.js";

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
  telemetry?: GatewayTelemetry;
  spanExporter?: SpanExporter;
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
  const telemetry =
    deps.telemetry ??
    createGatewayTelemetry({
      serviceName: deps.config.otelServiceName,
      otlpEndpoint: deps.config.otelExporterOtlpEndpoint,
      spanExporter: deps.spanExporter,
      useSimpleSpanProcessor: Boolean(deps.spanExporter),
      tracingEnabled: deps.config.otelTracesEnabled,
      initialProviders: providers.list(),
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
      onStateChange: (event) => {
        telemetry.metrics.recordCircuitStateChange(event);
        deps.onCircuitStateChange?.(event);
      },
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

  app.get(
    "/metrics",
    createMetricsHandler({
      metrics: telemetry.metrics,
      circuitBreakers,
    }),
  );

  app.use(
    "/admin/*",
    cors({
      origin: "*",
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Authorization", "Content-Type", "X-Admin-Key", "X-Admin-Api-Key"],
    }),
  );
  app.use("/admin/*", createAdminAuthMiddleware(deps.config.adminApiKey));
  app.route(
    "/admin",
    createAdminRoutes({
      db,
      config: deps.config,
      providers,
      rateLimiter,
      circuitBreakers,
    }),
  );

  app.use(
    "/v1/chat/completions",
    cors({
      origin: "*",
      allowMethods: ["POST", "OPTIONS"],
      allowHeaders: [
        "Authorization",
        "Content-Type",
        "X-Request-Id",
        "X-Mock-Status",
        "X-Mock-Retry-After",
        "X-Mock-Stream",
        "X-Mock-Ttft-Ms",
        "X-Mock-Chunk-Delay-Ms",
        "X-Mock-Response",
        "X-Mock-Error-Message",
        "X-Mock-Prompt-Tokens",
        "X-Mock-Completion-Tokens",
      ],
      exposeHeaders: [
        "X-Gateway-Cache",
        "X-Gateway-Provider",
        "X-Gateway-Fallback-Count",
        "X-Gateway-Trace-Id",
        "Retry-After",
      ],
    }),
  );

  app.use("/v1/chat/completions", async (c, next) => {
    const requestStartedAt = performance.now();
    c.set("requestStartedAt", requestStartedAt);

    const parentContext = telemetry.tracing.extractParentContext(c.req.raw.headers);
    const rawRootSpan = telemetry.tracing.tracer.startSpan(
      "POST /v1/chat/completions",
      {
        kind: SpanKind.SERVER,
        attributes: {
          [ATTR_HTTP_REQUEST_METHOD]: c.req.method,
          [ATTR_URL_PATH]: "/v1/chat/completions",
        },
      },
      parentContext,
    );
    const rootSpan = manageSpan(rawRootSpan);
    const traceContext = trace.setSpan(parentContext, rawRootSpan);
    const rootSpanContext = rawRootSpan.spanContext();
    const traceId = trace.isSpanContextValid(rootSpanContext) ? rootSpanContext.traceId : null;
    if (traceId) {
      c.header("X-Gateway-Trace-Id", traceId);
    }
    c.set("rootSpan", rootSpan);
    c.set("traceContext", traceContext);
    c.set("deferRootSpanEnd", false);

    try {
      await context.with(traceContext, () => next());
    } catch (err) {
      rootSpan.recordError(err);
      rootSpan.endOnce({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    }

    if (traceId && c.res && !c.res.headers.has("X-Gateway-Trace-Id")) {
      c.res.headers.set("X-Gateway-Trace-Id", traceId);
    }

    if (!c.get("deferRootSpanEnd")) {
      const status = c.res?.status ?? 200;
      rootSpan.setAttributes({
        [ATTR_HTTP_RESPONSE_STATUS_CODE]: status,
      });
      rootSpan.endOnce(
        status >= 500
          ? { code: SpanStatusCode.ERROR, message: `HTTP ${status}` }
          : undefined,
      );
    }
  });

  app.use(
    "/v1/chat/completions",
    createVirtualKeyAuthMiddleware(db, {
      requestLogger,
      telemetry,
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
      telemetry,
      pricingOverrides: deps.pricingOverrides,
      upstreamSecrets: [deps.config.openaiApiKey, deps.config.geminiApiKey],
      fetchImpl: deps.fetchImpl,
      onStreamComplete: deps.onStreamComplete,
    }),
  );

  return app;
}

import { context, SpanKind, SpanStatusCode, trace, type Span } from "@opentelemetry/api";
import { ATTR_ERROR_TYPE, ATTR_HTTP_RESPONSE_STATUS_CODE } from "@opentelemetry/semantic-conventions";
import {
  ATTR_GEN_AI_OPERATION_NAME,
  ATTR_GEN_AI_REQUEST_MODEL,
  ATTR_GEN_AI_REQUEST_STREAM,
  ATTR_GEN_AI_RESPONSE_MODEL,
  ATTR_GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK,
  ATTR_GEN_AI_SYSTEM,
  ATTR_GEN_AI_USAGE_INPUT_TOKENS,
  ATTR_GEN_AI_USAGE_OUTPUT_TOKENS,
  GEN_AI_OPERATION_NAME_VALUE_CHAT,
} from "@opentelemetry/semantic-conventions/incubating";
import type { Context } from "hono";
import { createReplaySseStream, type PromptCache } from "../cache/index.js";
import type { GatewayDatabase } from "../db.js";
import { openAiError, sanitizeSecretStrings } from "../errors.js";
import type { RequestLogInput, RequestLogger } from "../logging/index.js";
import type { GatewayAuthVariables } from "../middleware/auth.js";
import type { GatewayTelemetry } from "../observability/index.js";
import {
  isTimeoutError,
  normalizeFetchError,
  ProviderAdapterError,
  type OpenAiChatCompletionRequest,
  type ProviderRegistry,
} from "../providers/index.js";
import {
  calculateCostNanodollars,
  estimateChoiceTextTokens,
  estimateRequestConsumption,
  getModelPricing,
  nanodollarsToUsd,
  type ModelPricing,
  type RateLimitRejectionReason,
  type RateLimitReservation,
  type RedisRateLimiter,
} from "../ratelimit/index.js";
import type { CircuitBreakerRegistry, CircuitPermit } from "../resilience/index.js";
import { resolveModelAlias, type ResolvedModelAlias } from "../routing/aliases.js";
import { pipeSseResponseStream, type SseStreamMetrics } from "../streaming/sse.js";

export interface StreamCompletionEvent extends SseStreamMetrics {
  virtualKeyId: string;
  modelAlias: string;
  provider: string;
  upstreamModel: string;
  fallbackCount: number;
}

export interface ChatRouteConfig {
  db: GatewayDatabase;
  providers: ProviderRegistry;
  circuitBreakers?: CircuitBreakerRegistry;
  upstreamTimeoutMs: number;
  defaultMaxTokens?: number;
  rateLimiter?: RedisRateLimiter;
  promptCache?: PromptCache;
  requestLogger?: RequestLogger;
  telemetry?: GatewayTelemetry;
  pricingOverrides?: Record<string, ModelPricing>;
  upstreamSecrets?: Array<string | undefined>;
  fetchImpl?: typeof fetch;
  onStreamComplete?: (event: StreamCompletionEvent) => void | Promise<void>;
}

interface ChatCompletionPayload {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  stream_options?: unknown;
  [key: string]: unknown;
}

function formatRateLimitMessage(reason: RateLimitRejectionReason, retryAfterSeconds: number): string {
  switch (reason) {
    case "rpm_limit_exceeded":
      return `Rate limit exceeded: requests per minute (RPM) limit reached. Please retry after ${retryAfterSeconds}s.`;
    case "tpm_limit_exceeded":
      return `Rate limit exceeded: tokens per minute (TPM) limit reached. Please retry after ${retryAfterSeconds}s.`;
    case "usd_budget_exceeded":
      return "Rate limit exceeded: USD spend budget exhausted for this virtual API key.";
  }
}

async function readFirstNonEmptyChunk(
  stream: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): Promise<{
  firstChunk: Uint8Array | null;
  reader: ReadableStreamDefaultReader<Uint8Array>;
}> {
  const reader = stream.getReader();

  const readWithAbort = async () => {
    if (signal.aborted) {
      await reader.cancel(signal.reason).catch(() => {});
      throw signal.reason ?? new DOMException("Aborted", "AbortError");
    }

    let onAbort: (() => void) | null = null;
    const readPromise = reader.read();
    // Prevent unhandled rejection if abort wins the race and reader rejects asynchronously after cancel.
    readPromise.catch(() => {});

    try {
      const abortPromise = new Promise<never>((_, reject) => {
        onAbort = () => {
          void reader.cancel(signal.reason).catch(() => {});
          reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });

      return await Promise.race([readPromise, abortPromise]);
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  };

  while (true) {
    const result = await readWithAbort();
    if (result.done) {
      return { firstChunk: null, reader };
    }
    if (result.value && result.value.byteLength > 0) {
      return { firstChunk: result.value, reader };
    }
  }
}

function createPreloadedStream(
  firstChunk: Uint8Array,
  reader: ReadableStreamDefaultReader<Uint8Array>,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(firstChunk);
    },
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          if (value && value.byteLength > 0) {
            controller.enqueue(value);
            return;
          }
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason);
    },
  });
}

export function createChatCompletionsHandler(config: ChatRouteConfig) {
  const secrets = (config.upstreamSecrets ?? []).filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  const defaultMaxTokens = config.defaultMaxTokens ?? 1024;

  return async (c: Context<{ Variables: GatewayAuthVariables }>) => {
    const requestStartedAt = c.get("requestStartedAt") ?? performance.now();
    const virtualKey = c.get("virtualKey");
    const virtualKeyId = virtualKey?.id ?? null;
    const rootContext = c.get("traceContext") ?? context.active();
    const rootSpan = c.get("rootSpan");
    const tracer = config.telemetry?.tracing.tracer;
    const metrics = config.telemetry?.metrics;

    const recordRequestOutcome = (input: {
      statusCode: number;
      provider?: string | null;
      modelAlias?: string | null;
      cacheHit: boolean;
      stream: boolean;
      totalLatencyMs?: number;
    }) => {
      const elapsedMs = input.totalLatencyMs ?? Math.max(0, performance.now() - requestStartedAt);
      metrics?.recordRequest({
        route: "/v1/chat/completions",
        method: c.req.method,
        statusCode: input.statusCode,
        provider: input.provider ?? null,
        modelAlias: input.modelAlias ?? null,
        cacheHit: input.cacheHit,
        stream: input.stream,
        durationSeconds: elapsedMs / 1000,
      });
    };

    const logRequest = (
      entry: Omit<RequestLogInput, "totalLatencyMs"> & { totalLatencyMs?: number },
    ) => {
      const totalLatencyMs = entry.totalLatencyMs ?? Math.max(0, performance.now() - requestStartedAt);
      config.requestLogger?.enqueue({
        ...entry,
        totalLatencyMs,
      });
      recordRequestOutcome({
        statusCode: entry.statusCode,
        provider: entry.resolvedProvider,
        modelAlias: entry.modelAlias,
        cacheHit: entry.cacheHit,
        stream: entry.stream ?? false,
        totalLatencyMs,
      });
    };

    let body: ChatCompletionPayload;
    try {
      body = await c.req.json<ChatCompletionPayload>();
    } catch {
      rootSpan?.setAttributes({ "gateway.error.code": "invalid_json" });
      logRequest({
        virtualKeyId,
        modelAlias: null,
        resolvedProvider: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: 400,
        cacheHit: false,
        fallbackCount: 0,
        stream: false,
        errorCode: "invalid_json",
      });
      return c.json(
        openAiError("Invalid JSON in request body", "invalid_request_error", "invalid_json"),
        400,
      );
    }

    const rawModelAlias =
      body && typeof body === "object" && !Array.isArray(body) && typeof body.model === "string"
        ? body.model.trim() || null
        : null;
    const isStreamRequested = Boolean(
      body && typeof body === "object" && !Array.isArray(body) && body.stream === true,
    );

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      !Array.isArray(body.messages) ||
      body.messages.length === 0
    ) {
      rootSpan?.setAttributes({
        "gateway.error.code": "invalid_messages",
        ...(rawModelAlias ? { "gateway.model_alias": rawModelAlias } : {}),
      });
      logRequest({
        virtualKeyId,
        modelAlias: rawModelAlias,
        resolvedProvider: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: 400,
        cacheHit: false,
        fallbackCount: 0,
        stream: isStreamRequested,
        errorCode: "invalid_messages",
      });
      return c.json(
        openAiError(
          "'messages' is required and must be a non-empty array",
          "invalid_request_error",
          "invalid_messages",
          "messages",
        ),
        400,
      );
    }

    if (typeof body.model !== "string" || body.model.trim().length === 0) {
      rootSpan?.setAttributes({ "gateway.error.code": "invalid_model" });
      logRequest({
        virtualKeyId,
        modelAlias: null,
        resolvedProvider: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: 400,
        cacheHit: false,
        fallbackCount: 0,
        stream: isStreamRequested,
        errorCode: "invalid_model",
      });
      return c.json(
        openAiError(
          "'model' is required and must be a non-empty string",
          "invalid_request_error",
          "invalid_model",
          "model",
        ),
        400,
      );
    }

    if (body.stream !== undefined && body.stream !== null && typeof body.stream !== "boolean") {
      rootSpan?.setAttributes({
        "gateway.error.code": "invalid_stream",
        "gateway.model_alias": body.model.trim(),
      });
      logRequest({
        virtualKeyId,
        modelAlias: body.model.trim(),
        resolvedProvider: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: 400,
        cacheHit: false,
        fallbackCount: 0,
        stream: false,
        errorCode: "invalid_stream",
      });
      return c.json(
        openAiError(
          "'stream' must be a boolean",
          "invalid_request_error",
          "invalid_stream",
          "stream",
        ),
        400,
      );
    }

    const requestedAlias = body.model.trim();
    const isStream = body.stream === true;
    rootSpan?.setAttributes({
      "gateway.model_alias": requestedAlias,
      [ATTR_GEN_AI_REQUEST_MODEL]: requestedAlias,
      [ATTR_GEN_AI_REQUEST_STREAM]: isStream,
      [ATTR_GEN_AI_OPERATION_NAME]: GEN_AI_OPERATION_NAME_VALUE_CHAT,
    });

    const routingSpan = tracer?.startSpan(
      "gateway.routing",
      {
        kind: SpanKind.INTERNAL,
        attributes: {
          "gateway.model_alias": requestedAlias,
        },
      },
      rootContext,
    );
    const routingContext = routingSpan ? trace.setSpan(rootContext, routingSpan) : rootContext;

    let resolved: ResolvedModelAlias | null;
    try {
      resolved = await context.with(routingContext, () =>
        resolveModelAlias(config.db, requestedAlias),
      );
    } catch (err) {
      if (err instanceof Error) {
        routingSpan?.recordException(err);
      }
      routingSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "routing_unavailable" });
      routingSpan?.end();
      logRequest({
        virtualKeyId,
        modelAlias: requestedAlias,
        resolvedProvider: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: 503,
        cacheHit: false,
        fallbackCount: 0,
        stream: isStream,
        errorCode: "routing_unavailable",
      });
      return c.json(
        openAiError(
          "Model routing service is temporarily unavailable",
          "server_error",
          "routing_unavailable",
        ),
        503,
      );
    }

    if (!resolved) {
      routingSpan?.setAttributes({ "gateway.routing.found": false });
      routingSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "model_not_found" });
      routingSpan?.end();
      logRequest({
        virtualKeyId,
        modelAlias: requestedAlias,
        resolvedProvider: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: 404,
        cacheHit: false,
        fallbackCount: 0,
        stream: isStream,
        errorCode: "model_not_found",
      });
      return c.json(
        openAiError(
          `Unknown model alias '${requestedAlias}'. No active routing policy found.`,
          "invalid_request_error",
          "model_not_found",
          "model",
        ),
        404,
      );
    }

    const firstSupportedTarget = resolved.targets.find((t) => Boolean(config.providers.get(t.provider)));
    if (!firstSupportedTarget) {
      routingSpan?.setAttributes({
        "gateway.routing.found": true,
        "gateway.routing.supported": false,
      });
      routingSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "provider_not_supported" });
      routingSpan?.end();
      logRequest({
        virtualKeyId,
        modelAlias: resolved.alias,
        resolvedProvider: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: 501,
        cacheHit: false,
        fallbackCount: 0,
        stream: isStream,
        errorCode: "provider_not_supported",
      });
      return c.json(
        openAiError(
          `Upstream provider '${resolved.target.provider}' is not supported yet`,
          "not_implemented_error",
          "provider_not_supported",
        ),
        501,
      );
    }

    routingSpan?.setAttributes({
      "gateway.routing.found": true,
      "gateway.routing.supported": true,
      "gateway.routing.target_count": resolved.targets.length,
      "gateway.routing.ttft_timeout_ms": resolved.ttftTimeoutMs,
      "gateway.routing.primary_provider": firstSupportedTarget.provider,
      "gateway.routing.primary_model": firstSupportedTarget.model,
    });
    routingSpan?.setStatus({ code: SpanStatusCode.OK });
    routingSpan?.end();

    const requestPayload = body as OpenAiChatCompletionRequest;

    const cacheKey =
      config.promptCache && config.promptCache.isEligible(requestPayload)
        ? config.promptCache.buildKey(resolved.alias, requestPayload)
        : null;

    if (config.promptCache) {
      const cacheSpan = tracer?.startSpan(
        "gateway.cache.lookup",
        {
          kind: SpanKind.CLIENT,
          attributes: {
            "gateway.model_alias": resolved.alias,
            "gateway.cache.eligible": Boolean(cacheKey),
          },
        },
        rootContext,
      );
      const cacheContext = cacheSpan ? trace.setSpan(rootContext, cacheSpan) : rootContext;

      if (cacheKey) {
        try {
          const cached = await context.with(cacheContext, () => config.promptCache!.get(cacheKey));
          if (cached) {
            cacheSpan?.setAttributes({
              "gateway.cache.hit": true,
              "gateway.cache.kind": cached.kind,
            });
            cacheSpan?.setStatus({ code: SpanStatusCode.OK });
            cacheSpan?.end();

            metrics?.recordCacheLookup({ modelAlias: resolved.alias, result: "hit" });

            const cachedCompletionTokens =
              cached.kind === "json"
                ? (cached.body.usage?.completion_tokens ?? 0)
                : 0;
            const cachedPromptTokens =
              cached.kind === "json"
                ? (cached.body.usage?.prompt_tokens ?? 0)
                : 0;

            rootSpan?.setAttributes({
              "gateway.cache.hit": true,
              "gateway.cache.kind": cached.kind,
              [ATTR_GEN_AI_SYSTEM]: firstSupportedTarget.provider,
              [ATTR_GEN_AI_REQUEST_MODEL]: resolved.alias,
              [ATTR_GEN_AI_USAGE_INPUT_TOKENS]: cachedPromptTokens,
              [ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]: cachedCompletionTokens,
            });

            const cachedProvider = cached.provider ?? firstSupportedTarget.provider;

            if (cached.kind === "stream") {
              const replayStream = createReplaySseStream(cached.rawSse);
              logRequest({
                virtualKeyId: virtualKey.id,
                modelAlias: resolved.alias,
                resolvedProvider: null,
                resolvedModel: null,
                inputTokens: 0,
                outputTokens: 0,
                estimatedCostNanodollars: 0,
                ttftMs: null,
                statusCode: cached.status,
                cacheHit: true,
                fallbackCount: 0,
                stream: true,
                errorCode: null,
              });
              return c.newResponse(replayStream, cached.status as never, {
                "Content-Type": "text/event-stream; charset=utf-8",
                "Cache-Control": "no-cache, no-transform",
                Connection: "keep-alive",
                "X-Accel-Buffering": "no",
                "X-Gateway-Cache": "HIT",
                "X-Gateway-Provider": cachedProvider,
                "X-Gateway-Fallback-Count": "0",
              });
            }

            logRequest({
              virtualKeyId: virtualKey.id,
              modelAlias: resolved.alias,
              resolvedProvider: null,
              resolvedModel: null,
              inputTokens: 0,
              outputTokens: 0,
              estimatedCostNanodollars: 0,
              ttftMs: null,
              statusCode: cached.status,
              cacheHit: true,
              fallbackCount: 0,
              stream: false,
              errorCode: null,
            });
            c.header("X-Gateway-Cache", "HIT");
            c.header("X-Gateway-Provider", cachedProvider);
            c.header("X-Gateway-Fallback-Count", "0");
            return c.json(cached.body, cached.status as never);
          }

          cacheSpan?.setAttributes({ "gateway.cache.hit": false });
          cacheSpan?.setStatus({ code: SpanStatusCode.OK });
          cacheSpan?.end();
          metrics?.recordCacheLookup({ modelAlias: resolved.alias, result: "miss" });
        } catch (err) {
          console.error("[gateway:cache] cache lookup failed, bypassing:", err);
          if (err instanceof Error) {
            cacheSpan?.recordException(err);
          }
          cacheSpan?.setAttributes({ "gateway.cache.hit": false });
          cacheSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "cache_lookup_failed" });
          cacheSpan?.end();
          metrics?.recordCacheLookup({ modelAlias: resolved.alias, result: "miss" });
        }
      } else {
        cacheSpan?.setAttributes({ "gateway.cache.hit": false });
        cacheSpan?.setStatus({ code: SpanStatusCode.OK });
        cacheSpan?.end();
        metrics?.recordCacheLookup({ modelAlias: resolved.alias, result: "bypass" });
      }
    }

    rootSpan?.setAttributes({ "gateway.cache.hit": false });

    const estimate = estimateRequestConsumption({
      request: requestPayload,
      provider: firstSupportedTarget.provider,
      model: firstSupportedTarget.model,
      defaultMaxTokens,
      pricingOverrides: config.pricingOverrides,
    });

    let reservation: RateLimitReservation | null = null;
    if (config.rateLimiter) {
      const rateLimitSpan = tracer?.startSpan(
        "gateway.rate_limit",
        {
          kind: SpanKind.CLIENT,
          attributes: {
            "gateway.model_alias": resolved.alias,
            "gateway.rate_limit.estimated_tokens": estimate.estimatedTotalTokens,
            "gateway.rate_limit.estimated_cost_nanodollars": estimate.estimatedCostNanodollars,
          },
        },
        rootContext,
      );
      const rateLimitContext = rateLimitSpan
        ? trace.setSpan(rootContext, rateLimitSpan)
        : rootContext;

      try {
        const admission = await context.with(rateLimitContext, () =>
          config.rateLimiter!.admitAndReserve({
            virtualKey,
            estimatedTokens: estimate.estimatedTotalTokens,
            estimatedCostNanodollars: estimate.estimatedCostNanodollars,
          }),
        );

        if (!admission.allowed) {
          rateLimitSpan?.setAttributes({
            "gateway.rate_limit.allowed": false,
            "gateway.rate_limit.reason": admission.reason,
            "gateway.rate_limit.retry_after_seconds": admission.retryAfterSeconds,
          });
          rateLimitSpan?.setStatus({ code: SpanStatusCode.ERROR, message: admission.reason });
          rateLimitSpan?.end();

          logRequest({
            virtualKeyId: virtualKey.id,
            modelAlias: resolved.alias,
            resolvedProvider: null,
            resolvedModel: null,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostNanodollars: 0,
            ttftMs: null,
            statusCode: 429,
            cacheHit: false,
            fallbackCount: 0,
            stream: isStream,
            errorCode: admission.reason,
          });
          c.header("Retry-After", String(admission.retryAfterSeconds));
          c.header("X-Gateway-Cache", "MISS");
          c.header("X-Gateway-Fallback-Count", "0");
          return c.json(
            openAiError(
              formatRateLimitMessage(admission.reason, admission.retryAfterSeconds),
              "rate_limit_error",
              admission.reason,
            ),
            429,
          );
        }

        rateLimitSpan?.setAttributes({
          "gateway.rate_limit.allowed": true,
        });
        rateLimitSpan?.setStatus({ code: SpanStatusCode.OK });
        rateLimitSpan?.end();
        reservation = admission.reservation;
      } catch (err) {
        console.error("[gateway:ratelimit] admission check failed:", err);
        if (err instanceof Error) {
          rateLimitSpan?.recordException(err);
        }
        rateLimitSpan?.setAttributes({ "gateway.rate_limit.allowed": false });
        rateLimitSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "rate_limiter_unavailable" });
        rateLimitSpan?.end();

        logRequest({
          virtualKeyId: virtualKey.id,
          modelAlias: resolved.alias,
          resolvedProvider: null,
          resolvedModel: null,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostNanodollars: 0,
          ttftMs: null,
          statusCode: 503,
          cacheHit: false,
          fallbackCount: 0,
          stream: isStream,
          errorCode: "rate_limiter_unavailable",
        });
        c.header("X-Gateway-Cache", "MISS");
        return c.json(
          openAiError(
            "Rate limiter service is temporarily unavailable",
            "server_error",
            "rate_limiter_unavailable",
          ),
          503,
        );
      }
    }

    const passthroughHeaders = new Headers();
    for (const [key, value] of c.req.raw.headers.entries()) {
      const lower = key.toLowerCase();
      if (lower.startsWith("x-mock-") || lower === "x-request-id") {
        passthroughHeaders.set(key, value);
      }
    }

    const overallAbortController = new AbortController();
    const requestDeadlineMs = Date.now() + config.upstreamTimeoutMs;
    let overallTimedOut = false;
    let clientDisconnected = false;

    const overallTimeoutTimer = setTimeout(() => {
      overallTimedOut = true;
      overallAbortController.abort(new DOMException("Upstream request timed out", "TimeoutError"));
    }, config.upstreamTimeoutMs);
    overallTimeoutTimer.unref?.();

    const onClientAbort = () => {
      clientDisconnected = true;
      overallAbortController.abort(c.req.raw.signal.reason);
    };

    if (c.req.raw.signal.aborted) {
      onClientAbort();
    } else {
      c.req.raw.signal.addEventListener("abort", onClientAbort, { once: true });
    }

    const cleanupOverallAbortLinks = () => {
      clearTimeout(overallTimeoutTimer);
      c.req.raw.signal.removeEventListener("abort", onClientAbort);
    };

    const scheduleReconcile = (actualTokens: number, actualCostNanodollars: number) => {
      if (!reservation) {
        return;
      }
      void reservation
        .reconcile({
          actualTokens,
          actualCostNanodollars,
        })
        .catch((err) => {
          console.error("[gateway:ratelimit] async reconciliation failed:", err);
        });
    };

    const configuredTtftMs =
      resolved.ttftTimeoutMs > 0 ? resolved.ttftTimeoutMs : config.upstreamTimeoutMs;

    let fallbackCount = 0;
    let lastError: ProviderAdapterError | null = null;
    let lastCircuitRejection: (Extract<CircuitPermit, { allowed: false }> & { provider: string }) | null = null;
    let previousFailedProvider: string | null = null;
    let previousFailureReason: string | null = null;

    for (let targetIndex = 0; targetIndex < resolved.targets.length; targetIndex++) {
      const target = resolved.targets[targetIndex]!;
      if (clientDisconnected || c.req.raw.signal.aborted) {
        cleanupOverallAbortLinks();
        scheduleReconcile(0, 0);
        logRequest({
          virtualKeyId: virtualKey.id,
          modelAlias: resolved.alias,
          resolvedProvider: null,
          resolvedModel: null,
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostNanodollars: 0,
          ttftMs: null,
          statusCode: 499,
          cacheHit: false,
          fallbackCount,
          stream: isStream,
          errorCode: "client_abort",
        });
        return c.body(null, 499 as never);
      }

      if (overallTimedOut) {
        break;
      }

      const isFallbackHop = targetIndex > 0;
      let hopSpan: Span | undefined;
      if (isFallbackHop) {
        const fromProvider = previousFailedProvider ?? "unknown";
        const reason = previousFailureReason ?? "upstream_error";
        hopSpan = tracer?.startSpan(
          "gateway.fallback.hop",
          {
            kind: SpanKind.INTERNAL,
            attributes: {
              "gateway.fallback.attempt": targetIndex,
              "gateway.fallback.from_provider": fromProvider,
              "gateway.fallback.to_provider": target.provider,
              "gateway.fallback.to_model": target.model,
              "gateway.fallback.reason": reason,
              "gateway.model_alias": resolved.alias,
            },
          },
          rootContext,
        );
        metrics?.recordFallback({
          fromProvider,
          toProvider: target.provider,
          modelAlias: resolved.alias,
          reason,
        });
      }
      const attemptParentContext = hopSpan ? trace.setSpan(rootContext, hopSpan) : rootContext;

      const adapter = config.providers.get(target.provider);
      if (!adapter) {
        const skippedSpan = tracer?.startSpan(
          "gateway.upstream.call",
          {
            kind: SpanKind.CLIENT,
            attributes: {
              [ATTR_GEN_AI_OPERATION_NAME]: GEN_AI_OPERATION_NAME_VALUE_CHAT,
              [ATTR_GEN_AI_SYSTEM]: target.provider,
              [ATTR_GEN_AI_REQUEST_MODEL]: target.model,
              "gateway.model_alias": resolved.alias,
              "gateway.hop_index": targetIndex,
              "gateway.is_fallback": isFallbackHop,
              [ATTR_ERROR_TYPE]: "provider_not_supported",
            },
          },
          attemptParentContext,
        );
        skippedSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "provider_not_supported" });
        skippedSpan?.end();
        hopSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "provider_not_supported" });
        hopSpan?.end();
        previousFailedProvider = target.provider;
        previousFailureReason = "provider_not_supported";
        fallbackCount += 1;
        continue;
      }

      const permit = config.circuitBreakers?.acquirePermit(target.provider);
      if (permit && !permit.allowed) {
        lastCircuitRejection = { ...permit, provider: target.provider };
        const rejectedSpan = tracer?.startSpan(
          "gateway.upstream.call",
          {
            kind: SpanKind.CLIENT,
            attributes: {
              [ATTR_GEN_AI_OPERATION_NAME]: GEN_AI_OPERATION_NAME_VALUE_CHAT,
              [ATTR_GEN_AI_SYSTEM]: target.provider,
              [ATTR_GEN_AI_REQUEST_MODEL]: target.model,
              "gateway.model_alias": resolved.alias,
              "gateway.hop_index": targetIndex,
              "gateway.is_fallback": isFallbackHop,
              "gateway.circuit_breaker.allowed": false,
              "gateway.circuit_breaker.state": permit.state,
              [ATTR_ERROR_TYPE]: "circuit_open",
            },
          },
          attemptParentContext,
        );
        rejectedSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "circuit_open" });
        rejectedSpan?.end();
        hopSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "circuit_open" });
        hopSpan?.end();

        metrics?.recordProviderAttempt({
          provider: target.provider,
          modelAlias: resolved.alias,
          outcome: "circuit_open",
          errorReason: "circuit_open",
          statusCode: 503,
        });

        previousFailedProvider = target.provider;
        previousFailureReason = "circuit_open";
        fallbackCount += 1;
        continue;
      }

      const upstreamSpan = tracer?.startSpan(
        "gateway.upstream.call",
        {
          kind: SpanKind.CLIENT,
          attributes: {
            [ATTR_GEN_AI_OPERATION_NAME]: GEN_AI_OPERATION_NAME_VALUE_CHAT,
            [ATTR_GEN_AI_SYSTEM]: target.provider,
            [ATTR_GEN_AI_REQUEST_MODEL]: target.model,
            [ATTR_GEN_AI_REQUEST_STREAM]: isStream,
            "gateway.model_alias": resolved.alias,
            "gateway.hop_index": targetIndex,
            "gateway.is_fallback": isFallbackHop,
          },
        },
        attemptParentContext,
      );
      const upstreamContext = upstreamSpan
        ? trace.setSpan(attemptParentContext, upstreamSpan)
        : attemptParentContext;

      const attemptPassthroughHeaders = new Headers(passthroughHeaders);
      if (isFallbackHop && previousFailedProvider === "mock") {
        // When a primary mock target fails under simulated fault headers, let fallback hops execute cleanly.
        attemptPassthroughHeaders.delete("x-mock-status");
        attemptPassthroughHeaders.delete("x-mock-retry-after");
        attemptPassthroughHeaders.delete("x-mock-error-message");
      }
      config.telemetry?.tracing.injectHeaders(upstreamContext, attemptPassthroughHeaders);

      const remainingOverallMs = Math.max(1, requestDeadlineMs - Date.now());
      const effectiveTtftMs = Math.max(1, Math.min(configuredTtftMs, remainingOverallMs));

      const attemptAbortController = new AbortController();
      let attemptTtftTimedOut = false;

      const onOverallAbort = () => {
        attemptAbortController.abort(overallAbortController.signal.reason);
      };
      if (overallAbortController.signal.aborted) {
        onOverallAbort();
      } else {
        overallAbortController.signal.addEventListener("abort", onOverallAbort, { once: true });
      }

      const ttftTimer = setTimeout(() => {
        attemptTtftTimedOut = true;
        attemptAbortController.abort(
          new DOMException(
            `Upstream provider '${target.provider}' exceeded TTFT timeout (${effectiveTtftMs}ms)`,
            "TimeoutError",
          ),
        );
      }, effectiveTtftMs);
      ttftTimer.unref?.();

      const cleanupAttemptLink = () => {
        clearTimeout(ttftTimer);
        overallAbortController.signal.removeEventListener("abort", onOverallAbort);
      };

      try {
        const upstreamDispatchAt = performance.now();

        const result = await context.with(upstreamContext, () =>
          adapter.chatCompletion({
            targetModel: target.model,
            body: requestPayload,
            stream: isStream,
            passthroughHeaders: attemptPassthroughHeaders,
            signal: attemptAbortController.signal,
            fetchImpl: config.fetchImpl,
          }),
        );

        const retryAfter = result.headers.get("retry-after");
        const winningPricing = getModelPricing(
          target.provider,
          target.model,
          config.pricingOverrides,
        );

        if (result.kind === "stream") {
          const { firstChunk, reader } = await readFirstNonEmptyChunk(
            result.stream,
            attemptAbortController.signal,
          );

          if (!firstChunk) {
            reader.releaseLock();
            throw new ProviderAdapterError({
              provider: target.provider,
              status: 502,
              type: "server_error",
              code: "upstream_invalid_response",
              message: `Upstream provider '${target.provider}' closed stream before emitting first token chunk`,
              reason: "invalid_response",
              retryable: true,
            });
          }

          // First SSE byte has arrived within TTFT timeout: commit to this provider and stop TTFT timer.
          // Mid-stream failover never occurs after this point.
          clearTimeout(ttftTimer);
          upstreamSpan?.addEvent("gen_ai.first_chunk");

          const preloadedStream = createPreloadedStream(firstChunk, reader);
          const promptCache = config.promptCache;
          const shouldPersistStream =
            Boolean(cacheKey && promptCache) && result.status >= 200 && result.status < 300;
          const attemptFallbackCount = fallbackCount;

          c.set("deferRootSpanEnd", true);

          const downstreamBody = pipeSseResponseStream(preloadedStream, {
            upstreamDispatchAt,
            signal: attemptAbortController.signal,
            captureChunks: shouldPersistStream,
            onBeforeClose:
              shouldPersistStream && cacheKey && promptCache
                ? async ({ rawSse }) => {
                    try {
                      await promptCache.set(cacheKey, {
                        kind: "stream",
                        status: result.status,
                        rawSse,
                        provider: target.provider,
                        model: target.model,
                        cachedAt: new Date().toISOString(),
                      });
                    } catch (err) {
                      console.error("[gateway:cache] failed to persist stream response:", err);
                    }
                  }
                : undefined,
            isAborted: () =>
              !overallTimedOut &&
              (clientDisconnected ||
                c.req.raw.signal.aborted ||
                attemptAbortController.signal.aborted),
            onCancel: (reason) => {
              clientDisconnected = true;
              overallAbortController.abort(reason);
            },
            onComplete: (streamMetrics) => {
              cleanupAttemptLink();
              cleanupOverallAbortLinks();

              if (permit?.allowed) {
                if (streamMetrics.aborted) {
                  permit.onCancel();
                } else if (streamMetrics.completed) {
                  permit.onSuccess();
                } else {
                  permit.onFailure();
                }
              }

              let actualPromptTokens = 0;
              let actualCompletionTokens = 0;
              let actualTotalTokens = 0;

              if (streamMetrics.usage) {
                actualPromptTokens = streamMetrics.usage.promptTokens;
                actualCompletionTokens = streamMetrics.usage.completionTokens;
                actualTotalTokens = streamMetrics.usage.totalTokens;
              } else if (streamMetrics.chunkCount > 0) {
                actualPromptTokens = estimate.estimatedPromptTokens;
                actualCompletionTokens = streamMetrics.estimatedCompletionTokens;
                actualTotalTokens = actualPromptTokens + actualCompletionTokens;
              }

              const actualCostNanodollars = calculateCostNanodollars(
                winningPricing,
                actualPromptTokens,
                actualCompletionTokens,
              );
              const usdSpend = nanodollarsToUsd(actualCostNanodollars);

              if (reservation) {
                scheduleReconcile(actualTotalTokens, actualCostNanodollars);
              }

              metrics?.recordProviderAttempt({
                provider: target.provider,
                modelAlias: resolved.alias,
                outcome: streamMetrics.aborted
                  ? "client_abort"
                  : streamMetrics.completed
                    ? "success"
                    : "error",
                ...(streamMetrics.error ? { errorReason: streamMetrics.error, statusCode: 502 } : {}),
              });

              if (streamMetrics.ttftMs !== null) {
                metrics?.recordTtft({
                  provider: target.provider,
                  modelAlias: resolved.alias,
                  ttftSeconds: streamMetrics.ttftMs / 1000,
                });
              }

              metrics?.recordTokensAndSpend({
                provider: target.provider,
                modelAlias: resolved.alias,
                inputTokens: actualPromptTokens,
                outputTokens: actualCompletionTokens,
                usdSpend,
              });

              const spanAttributes = {
                [ATTR_GEN_AI_SYSTEM]: target.provider,
                [ATTR_GEN_AI_REQUEST_MODEL]: target.model,
                [ATTR_GEN_AI_RESPONSE_MODEL]: target.model,
                [ATTR_GEN_AI_USAGE_INPUT_TOKENS]: actualPromptTokens,
                [ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]: actualCompletionTokens,
                [ATTR_HTTP_RESPONSE_STATUS_CODE]: streamMetrics.aborted ? 499 : result.status,
                "gateway.fallback_count": attemptFallbackCount,
                "gateway.stream.chunk_count": streamMetrics.chunkCount,
                "gateway.stream.aborted": streamMetrics.aborted,
                "gateway.estimated_usd_cost": usdSpend,
                ...(streamMetrics.ttftMs !== null
                  ? {
                      [ATTR_GEN_AI_RESPONSE_TIME_TO_FIRST_CHUNK]: streamMetrics.ttftMs / 1000,
                      "gateway.ttft_ms": streamMetrics.ttftMs,
                    }
                  : {}),
              };

              upstreamSpan?.setAttributes(spanAttributes);
              if (streamMetrics.aborted || !streamMetrics.completed) {
                const errMsg = streamMetrics.error ?? "stream_aborted";
                upstreamSpan?.setStatus({ code: SpanStatusCode.ERROR, message: errMsg });
                hopSpan?.setStatus({ code: SpanStatusCode.ERROR, message: errMsg });
              } else {
                upstreamSpan?.setStatus({ code: SpanStatusCode.OK });
                hopSpan?.setStatus({ code: SpanStatusCode.OK });
              }
              upstreamSpan?.end();
              hopSpan?.end();

              rootSpan?.setAttributes({
                ...spanAttributes,
                [ATTR_GEN_AI_REQUEST_MODEL]: resolved.alias,
                "gateway.upstream_model": target.model,
              });
              rootSpan?.endOnce(
                streamMetrics.aborted || !streamMetrics.completed
                  ? {
                      code: SpanStatusCode.ERROR,
                      message: streamMetrics.error ?? "stream_aborted",
                    }
                  : { code: SpanStatusCode.OK },
              );

              logRequest({
                virtualKeyId: virtualKey.id,
                modelAlias: resolved.alias,
                resolvedProvider: target.provider,
                resolvedModel: target.model,
                inputTokens: actualPromptTokens,
                outputTokens: actualCompletionTokens,
                estimatedCostNanodollars: actualCostNanodollars,
                ttftMs: streamMetrics.ttftMs,
                statusCode: result.status,
                cacheHit: false,
                fallbackCount: attemptFallbackCount,
                stream: true,
                errorCode: streamMetrics.error ?? (streamMetrics.aborted ? "client_abort" : null),
              });

              return config.onStreamComplete?.({
                virtualKeyId: virtualKey.id,
                modelAlias: resolved.alias,
                provider: target.provider,
                upstreamModel: target.model,
                fallbackCount: attemptFallbackCount,
                ...streamMetrics,
              });
            },
          });

          const sseHeaders: Record<string, string> = {
            "Content-Type": "text/event-stream; charset=utf-8",
            "Cache-Control": "no-cache, no-transform",
            Connection: "keep-alive",
            "X-Accel-Buffering": "no",
            "X-Gateway-Cache": "MISS",
            "X-Gateway-Provider": target.provider,
            "X-Gateway-Fallback-Count": String(attemptFallbackCount),
          };
          if (retryAfter) {
            sseHeaders["Retry-After"] = retryAfter;
          }

          return c.newResponse(downstreamBody, result.status as never, sseHeaders);
        }

        cleanupAttemptLink();
        cleanupOverallAbortLinks();

        if (permit?.allowed) {
          if (result.status >= 200 && result.status < 300) {
            permit.onSuccess();
          } else {
            permit.onCancel();
          }
        }

        if (cacheKey && config.promptCache && result.status >= 200 && result.status < 300) {
          try {
            await config.promptCache.set(cacheKey, {
              kind: "json",
              status: result.status,
              body: result.body,
              provider: target.provider,
              model: target.model,
              cachedAt: new Date().toISOString(),
            });
          } catch (err) {
            console.error("[gateway:cache] failed to persist json response:", err);
          }
        }

        const actualPromptTokens = result.usage?.prompt_tokens ?? estimate.estimatedPromptTokens;
        const actualCompletionTokens =
          result.usage?.completion_tokens ?? estimateChoiceTextTokens(result.body);
        const actualTotalTokens =
          result.usage?.total_tokens ?? actualPromptTokens + actualCompletionTokens;
        const actualCostNanodollars = calculateCostNanodollars(
          winningPricing,
          actualPromptTokens,
          actualCompletionTokens,
        );
        const usdSpend = nanodollarsToUsd(actualCostNanodollars);

        if (reservation) {
          scheduleReconcile(actualTotalTokens, actualCostNanodollars);
        }

        metrics?.recordProviderAttempt({
          provider: target.provider,
          modelAlias: resolved.alias,
          outcome: "success",
        });
        metrics?.recordTokensAndSpend({
          provider: target.provider,
          modelAlias: resolved.alias,
          inputTokens: actualPromptTokens,
          outputTokens: actualCompletionTokens,
          usdSpend,
        });

        const responseModel =
          typeof result.body.model === "string" && result.body.model.length > 0
            ? result.body.model
            : target.model;

        const spanAttributes = {
          [ATTR_GEN_AI_SYSTEM]: target.provider,
          [ATTR_GEN_AI_REQUEST_MODEL]: target.model,
          [ATTR_GEN_AI_RESPONSE_MODEL]: responseModel,
          [ATTR_GEN_AI_USAGE_INPUT_TOKENS]: actualPromptTokens,
          [ATTR_GEN_AI_USAGE_OUTPUT_TOKENS]: actualCompletionTokens,
          [ATTR_HTTP_RESPONSE_STATUS_CODE]: result.status,
          "gateway.fallback_count": fallbackCount,
          "gateway.estimated_usd_cost": usdSpend,
        };

        upstreamSpan?.setAttributes(spanAttributes);
        upstreamSpan?.setStatus({ code: SpanStatusCode.OK });
        upstreamSpan?.end();
        hopSpan?.setStatus({ code: SpanStatusCode.OK });
        hopSpan?.end();

        rootSpan?.setAttributes({
          ...spanAttributes,
          [ATTR_GEN_AI_REQUEST_MODEL]: resolved.alias,
          "gateway.upstream_model": target.model,
        });

        logRequest({
          virtualKeyId: virtualKey.id,
          modelAlias: resolved.alias,
          resolvedProvider: target.provider,
          resolvedModel: target.model,
          inputTokens: actualPromptTokens,
          outputTokens: actualCompletionTokens,
          estimatedCostNanodollars: actualCostNanodollars,
          ttftMs: null,
          statusCode: result.status,
          cacheHit: false,
          fallbackCount,
          stream: false,
          errorCode: null,
        });

        if (retryAfter) {
          c.header("Retry-After", retryAfter);
        }
        c.header("X-Gateway-Cache", "MISS");
        c.header("X-Gateway-Provider", target.provider);
        c.header("X-Gateway-Fallback-Count", String(fallbackCount));
        return c.json(result.body, result.status as never);
      } catch (err) {
        cleanupAttemptLink();

        if (
          (clientDisconnected || c.req.raw.signal.aborted) &&
          !attemptTtftTimedOut &&
          !overallTimedOut
        ) {
          if (permit?.allowed) {
            permit.onCancel();
          }
          cleanupOverallAbortLinks();
          scheduleReconcile(0, 0);

          upstreamSpan?.setAttributes({
            [ATTR_HTTP_RESPONSE_STATUS_CODE]: 499,
            [ATTR_ERROR_TYPE]: "client_abort",
          });
          upstreamSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "client_abort" });
          upstreamSpan?.end();
          hopSpan?.setStatus({ code: SpanStatusCode.ERROR, message: "client_abort" });
          hopSpan?.end();

          metrics?.recordProviderAttempt({
            provider: target.provider,
            modelAlias: resolved.alias,
            outcome: "client_abort",
          });

          logRequest({
            virtualKeyId: virtualKey.id,
            modelAlias: resolved.alias,
            resolvedProvider: target.provider,
            resolvedModel: target.model,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostNanodollars: 0,
            ttftMs: null,
            statusCode: 499,
            cacheHit: false,
            fallbackCount,
            stream: isStream,
            errorCode: "client_abort",
          });
          return c.body(null, 499 as never);
        }

        let normalizedError: ProviderAdapterError;
        if (attemptTtftTimedOut && !overallTimedOut) {
          normalizedError = new ProviderAdapterError({
            provider: target.provider,
            status: 504,
            type: "server_error",
            code: "upstream_timeout",
            message: `Upstream provider '${target.provider}' exceeded TTFT timeout (${configuredTtftMs}ms)`,
            reason: "timeout",
            retryable: true,
            cause: err,
          });
        } else if (err instanceof ProviderAdapterError) {
          normalizedError = err;
        } else if (overallTimedOut || isTimeoutError(err, attemptAbortController.signal)) {
          normalizedError = new ProviderAdapterError({
            provider: target.provider,
            status: 504,
            type: "server_error",
            code: "upstream_timeout",
            message: "Upstream request timed out",
            reason: "timeout",
            retryable: true,
            cause: err,
          });
        } else {
          normalizedError = normalizeFetchError(err, {
            provider: target.provider,
            signal: attemptAbortController.signal,
            secrets,
          });
        }

        upstreamSpan?.recordException(normalizedError);
        upstreamSpan?.setAttributes({
          [ATTR_HTTP_RESPONSE_STATUS_CODE]: normalizedError.status,
          [ATTR_ERROR_TYPE]: normalizedError.reason,
          "gateway.error.code": normalizedError.code,
          "gateway.error.retryable": normalizedError.retryable,
        });
        upstreamSpan?.setStatus({ code: SpanStatusCode.ERROR, message: normalizedError.message });
        upstreamSpan?.end();

        hopSpan?.setStatus({ code: SpanStatusCode.ERROR, message: normalizedError.message });
        hopSpan?.end();

        if (normalizedError.reason === "client_abort") {
          if (permit?.allowed) {
            permit.onCancel();
          }
          cleanupOverallAbortLinks();
          scheduleReconcile(0, 0);
          metrics?.recordProviderAttempt({
            provider: target.provider,
            modelAlias: resolved.alias,
            outcome: "client_abort",
          });
          logRequest({
            virtualKeyId: virtualKey.id,
            modelAlias: resolved.alias,
            resolvedProvider: target.provider,
            resolvedModel: target.model,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostNanodollars: 0,
            ttftMs: null,
            statusCode: 499,
            cacheHit: false,
            fallbackCount,
            stream: isStream,
            errorCode: "client_abort",
          });
          return c.body(null, 499 as never);
        }

        metrics?.recordProviderAttempt({
          provider: target.provider,
          modelAlias: resolved.alias,
          outcome: "error",
          errorReason: normalizedError.reason,
          statusCode: normalizedError.status,
        });

        if (!normalizedError.retryable) {
          if (permit?.allowed) {
            permit.onCancel();
          }
          cleanupOverallAbortLinks();
          scheduleReconcile(0, 0);
          rootSpan?.setAttributes({
            [ATTR_GEN_AI_SYSTEM]: target.provider,
            "gateway.fallback_count": fallbackCount,
            "gateway.error.code": normalizedError.code,
          });
          logRequest({
            virtualKeyId: virtualKey.id,
            modelAlias: resolved.alias,
            resolvedProvider: target.provider,
            resolvedModel: target.model,
            inputTokens: 0,
            outputTokens: 0,
            estimatedCostNanodollars: 0,
            ttftMs: null,
            statusCode: normalizedError.status,
            cacheHit: false,
            fallbackCount,
            stream: isStream,
            errorCode: normalizedError.code,
          });
          if (normalizedError.retryAfter) {
            c.header("Retry-After", normalizedError.retryAfter);
          }
          c.header("X-Gateway-Cache", "MISS");
          c.header("X-Gateway-Provider", target.provider);
          c.header("X-Gateway-Fallback-Count", String(fallbackCount));
          return c.json(normalizedError.toOpenAiError(), normalizedError.status as never);
        }

        if (permit?.allowed) {
          permit.onFailure();
        }
        lastError = normalizedError;
        previousFailedProvider = target.provider;
        previousFailureReason = normalizedError.reason;
        fallbackCount += 1;
      }
    }

    cleanupOverallAbortLinks();
    scheduleReconcile(0, 0);

    rootSpan?.setAttributes({
      "gateway.fallback_count": fallbackCount,
    });

    if (lastError) {
      rootSpan?.setAttributes({ "gateway.error.code": lastError.code });
      logRequest({
        virtualKeyId: virtualKey.id,
        modelAlias: resolved.alias,
        resolvedProvider: null,
        resolvedModel: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: lastError.status,
        cacheHit: false,
        fallbackCount,
        stream: isStream,
        errorCode: lastError.code,
      });
      if (lastError.retryAfter) {
        c.header("Retry-After", lastError.retryAfter);
      }
      c.header("X-Gateway-Cache", "MISS");
      c.header("X-Gateway-Fallback-Count", String(fallbackCount));
      return c.json(lastError.toOpenAiError(), lastError.status as never);
    }

    if (lastCircuitRejection) {
      rootSpan?.setAttributes({ "gateway.error.code": "circuit_open" });
      logRequest({
        virtualKeyId: virtualKey.id,
        modelAlias: resolved.alias,
        resolvedProvider: null,
        resolvedModel: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: 503,
        cacheHit: false,
        fallbackCount,
        stream: isStream,
        errorCode: "circuit_open",
      });
      c.header("Retry-After", String(lastCircuitRejection.retryAfterSeconds));
      c.header("X-Gateway-Cache", "MISS");
      c.header("X-Gateway-Fallback-Count", String(fallbackCount));
      return c.json(
        openAiError(
          `Upstream providers for model alias '${resolved.alias}' are temporarily unavailable (circuit breaker open)`,
          "server_error",
          "circuit_open",
        ),
        503,
      );
    }

    if (overallTimedOut) {
      rootSpan?.setAttributes({ "gateway.error.code": "upstream_timeout" });
      logRequest({
        virtualKeyId: virtualKey.id,
        modelAlias: resolved.alias,
        resolvedProvider: null,
        resolvedModel: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        statusCode: 504,
        cacheHit: false,
        fallbackCount,
        stream: isStream,
        errorCode: "upstream_timeout",
      });
      c.header("X-Gateway-Cache", "MISS");
      c.header("X-Gateway-Fallback-Count", String(fallbackCount));
      return c.json(
        openAiError("Upstream request timed out", "server_error", "upstream_timeout"),
        504,
      );
    }

    rootSpan?.setAttributes({ "gateway.error.code": "upstream_unavailable" });
    logRequest({
      virtualKeyId: virtualKey.id,
      modelAlias: resolved.alias,
      resolvedProvider: null,
      resolvedModel: null,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostNanodollars: 0,
      ttftMs: null,
      statusCode: 502,
      cacheHit: false,
      fallbackCount,
      stream: isStream,
      errorCode: "upstream_unavailable",
    });
    c.header("X-Gateway-Cache", "MISS");
    c.header("X-Gateway-Fallback-Count", String(fallbackCount));
    return c.json(
      openAiError(
        sanitizeSecretStrings("No upstream providers available for request", secrets),
        "server_error",
        "upstream_unavailable",
      ),
      502,
    );
  };
}

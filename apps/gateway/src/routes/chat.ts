import type { Context } from "hono";
import { createReplaySseStream, type PromptCache } from "../cache/index.js";
import type { GatewayDatabase } from "../db.js";
import { openAiError, sanitizeSecretStrings } from "../errors.js";
import type { RequestLogInput, RequestLogger } from "../logging/index.js";
import type { GatewayAuthVariables } from "../middleware/auth.js";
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

    const logRequest = (
      entry: Omit<RequestLogInput, "totalLatencyMs"> & { totalLatencyMs?: number },
    ) => {
      config.requestLogger?.enqueue({
        ...entry,
        totalLatencyMs: entry.totalLatencyMs ?? Math.max(0, performance.now() - requestStartedAt),
      });
    };

    let body: ChatCompletionPayload;
    try {
      body = await c.req.json<ChatCompletionPayload>();
    } catch {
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
    const isStreamRequested =
      body && typeof body === "object" && !Array.isArray(body) && body.stream === true;

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      !Array.isArray(body.messages) ||
      body.messages.length === 0
    ) {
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
    let resolved: ResolvedModelAlias | null;
    try {
      resolved = await resolveModelAlias(config.db, requestedAlias);
    } catch {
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

    const requestPayload = body as OpenAiChatCompletionRequest;

    const cacheKey =
      config.promptCache && config.promptCache.isEligible(requestPayload)
        ? config.promptCache.buildKey(resolved.alias, requestPayload)
        : null;

    if (cacheKey && config.promptCache) {
      try {
        const cached = await config.promptCache.get(cacheKey);
        if (cached) {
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
          return c.json(cached.body, cached.status as never);
        }
      } catch (err) {
        console.error("[gateway:cache] cache lookup failed, bypassing:", err);
      }
    }

    const estimate = estimateRequestConsumption({
      request: requestPayload,
      provider: firstSupportedTarget.provider,
      model: firstSupportedTarget.model,
      defaultMaxTokens,
      pricingOverrides: config.pricingOverrides,
    });

    let reservation: RateLimitReservation | null = null;
    if (config.rateLimiter) {
      try {
        const admission = await config.rateLimiter.admitAndReserve({
          virtualKey,
          estimatedTokens: estimate.estimatedTotalTokens,
          estimatedCostNanodollars: estimate.estimatedCostNanodollars,
        });

        if (!admission.allowed) {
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
          return c.json(
            openAiError(
              formatRateLimitMessage(admission.reason, admission.retryAfterSeconds),
              "rate_limit_error",
              admission.reason,
            ),
            429,
          );
        }

        reservation = admission.reservation;
      } catch (err) {
        console.error("[gateway:ratelimit] admission check failed:", err);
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
    let lastCircuitRejection: Extract<CircuitPermit, { allowed: false }> | null = null;

    for (const target of resolved.targets) {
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

      const adapter = config.providers.get(target.provider);
      if (!adapter) {
        fallbackCount += 1;
        continue;
      }

      const permit = config.circuitBreakers?.acquirePermit(target.provider);
      if (permit && !permit.allowed) {
        lastCircuitRejection = permit;
        fallbackCount += 1;
        continue;
      }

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

        const result = await adapter.chatCompletion({
          targetModel: target.model,
          body: requestPayload,
          stream: isStream,
          passthroughHeaders,
          signal: attemptAbortController.signal,
          fetchImpl: config.fetchImpl,
        });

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

          const preloadedStream = createPreloadedStream(firstChunk, reader);
          const promptCache = config.promptCache;
          const shouldPersistStream =
            Boolean(cacheKey && promptCache) && result.status >= 200 && result.status < 300;
          const attemptFallbackCount = fallbackCount;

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
            onComplete: (metrics) => {
              cleanupAttemptLink();
              cleanupOverallAbortLinks();

              if (permit?.allowed) {
                if (metrics.aborted) {
                  permit.onCancel();
                } else if (metrics.completed) {
                  permit.onSuccess();
                } else {
                  permit.onFailure();
                }
              }

              let actualPromptTokens = 0;
              let actualCompletionTokens = 0;
              let actualTotalTokens = 0;

              if (metrics.usage) {
                actualPromptTokens = metrics.usage.promptTokens;
                actualCompletionTokens = metrics.usage.completionTokens;
                actualTotalTokens = metrics.usage.totalTokens;
              } else if (metrics.chunkCount > 0) {
                actualPromptTokens = estimate.estimatedPromptTokens;
                actualCompletionTokens = metrics.estimatedCompletionTokens;
                actualTotalTokens = actualPromptTokens + actualCompletionTokens;
              }

              const actualCostNanodollars = calculateCostNanodollars(
                winningPricing,
                actualPromptTokens,
                actualCompletionTokens,
              );

              if (reservation) {
                scheduleReconcile(actualTotalTokens, actualCostNanodollars);
              }

              logRequest({
                virtualKeyId: virtualKey.id,
                modelAlias: resolved.alias,
                resolvedProvider: target.provider,
                resolvedModel: target.model,
                inputTokens: actualPromptTokens,
                outputTokens: actualCompletionTokens,
                estimatedCostNanodollars: actualCostNanodollars,
                ttftMs: metrics.ttftMs,
                statusCode: result.status,
                cacheHit: false,
                fallbackCount: attemptFallbackCount,
                stream: true,
                errorCode: metrics.error ?? (metrics.aborted ? "client_abort" : null),
              });

              return config.onStreamComplete?.({
                virtualKeyId: virtualKey.id,
                modelAlias: resolved.alias,
                provider: target.provider,
                upstreamModel: target.model,
                fallbackCount: attemptFallbackCount,
                ...metrics,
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

        if (reservation) {
          scheduleReconcile(actualTotalTokens, actualCostNanodollars);
        }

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

        if (normalizedError.reason === "client_abort") {
          if (permit?.allowed) {
            permit.onCancel();
          }
          cleanupOverallAbortLinks();
          scheduleReconcile(0, 0);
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

        if (!normalizedError.retryable) {
          if (permit?.allowed) {
            permit.onCancel();
          }
          cleanupOverallAbortLinks();
          scheduleReconcile(0, 0);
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
        fallbackCount += 1;
      }
    }

    cleanupOverallAbortLinks();
    scheduleReconcile(0, 0);

    if (lastError) {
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
      return c.json(lastError.toOpenAiError(), lastError.status as never);
    }

    if (lastCircuitRejection) {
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
      return c.json(
        openAiError(
          `Upstream providers for model alias '${resolved.alias}' are temporarily unavailable (circuit breaker open)`,
          "server_error",
          "circuit_open",
        ),
        503,
      );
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
      statusCode: 502,
      cacheHit: false,
      fallbackCount,
      stream: isStream,
      errorCode: "upstream_unavailable",
    });
    c.header("X-Gateway-Cache", "MISS");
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

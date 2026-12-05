import type { Context } from "hono";
import { createReplaySseStream, type PromptCache } from "../cache/index.js";
import type { GatewayDatabase } from "../db.js";
import { openAiError, sanitizeSecretStrings } from "../errors.js";
import type { GatewayAuthVariables } from "../middleware/auth.js";
import {
  ProviderAdapterError,
  type OpenAiChatCompletionRequest,
  type ProviderRegistry,
} from "../providers/index.js";
import {
  calculateCostNanodollars,
  estimateChoiceTextTokens,
  estimateRequestConsumption,
  type ModelPricing,
  type RateLimitRejectionReason,
  type RateLimitReservation,
  type RedisRateLimiter,
} from "../ratelimit/index.js";
import { resolveModelAlias, type ResolvedModelAlias } from "../routing/aliases.js";
import { pipeSseResponseStream, type SseStreamMetrics } from "../streaming/sse.js";

export interface StreamCompletionEvent extends SseStreamMetrics {
  virtualKeyId: string;
  modelAlias: string;
  provider: string;
  upstreamModel: string;
}

export interface ChatRouteConfig {
  db: GatewayDatabase;
  providers: ProviderRegistry;
  upstreamTimeoutMs: number;
  defaultMaxTokens?: number;
  rateLimiter?: RedisRateLimiter;
  promptCache?: PromptCache;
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

export function createChatCompletionsHandler(config: ChatRouteConfig) {
  const secrets = (config.upstreamSecrets ?? []).filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );
  const defaultMaxTokens = config.defaultMaxTokens ?? 1024;

  return async (c: Context<{ Variables: GatewayAuthVariables }>) => {
    let body: ChatCompletionPayload;
    try {
      body = await c.req.json<ChatCompletionPayload>();
    } catch {
      return c.json(
        openAiError("Invalid JSON in request body", "invalid_request_error", "invalid_json"),
        400,
      );
    }

    if (
      !body ||
      typeof body !== "object" ||
      Array.isArray(body) ||
      !Array.isArray(body.messages) ||
      body.messages.length === 0
    ) {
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
    let resolved: ResolvedModelAlias | null;
    try {
      resolved = await resolveModelAlias(config.db, requestedAlias);
    } catch {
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

    const adapter = config.providers.get(resolved.target.provider);
    if (!adapter) {
      return c.json(
        openAiError(
          `Upstream provider '${resolved.target.provider}' is not supported yet`,
          "not_implemented_error",
          "provider_not_supported",
        ),
        501,
      );
    }

    const virtualKey = c.get("virtualKey");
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
            return c.newResponse(replayStream, cached.status as never, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "X-Accel-Buffering": "no",
              "X-Gateway-Cache": "HIT",
            });
          }

          c.header("X-Gateway-Cache", "HIT");
          return c.json(cached.body, cached.status as never);
        }
      } catch (err) {
        console.error("[gateway:cache] cache lookup failed, bypassing:", err);
      }
    }

    const estimate = estimateRequestConsumption({
      request: requestPayload,
      provider: resolved.target.provider,
      model: resolved.target.model,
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

    const upstreamAbortController = new AbortController();
    let timedOut = false;
    let clientDisconnected = false;

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      upstreamAbortController.abort(new DOMException("Upstream request timed out", "TimeoutError"));
    }, config.upstreamTimeoutMs);
    timeoutTimer.unref?.();

    const onClientAbort = () => {
      clientDisconnected = true;
      upstreamAbortController.abort(c.req.raw.signal.reason);
    };

    if (c.req.raw.signal.aborted) {
      onClientAbort();
    } else {
      c.req.raw.signal.addEventListener("abort", onClientAbort, { once: true });
    }

    const cleanupAbortLinks = () => {
      clearTimeout(timeoutTimer);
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

    try {
      const upstreamDispatchAt = performance.now();

      const result = await adapter.chatCompletion({
        targetModel: resolved.target.model,
        body: requestPayload,
        stream: body.stream === true,
        passthroughHeaders,
        signal: upstreamAbortController.signal,
        fetchImpl: config.fetchImpl,
      });

      const retryAfter = result.headers.get("retry-after");
      if (retryAfter) {
        c.header("Retry-After", retryAfter);
      }

      if (result.kind === "stream") {
        const promptCache = config.promptCache;
        const shouldPersistStream =
          Boolean(cacheKey && promptCache) && result.status >= 200 && result.status < 300;

        const downstreamBody = pipeSseResponseStream(result.stream, {
          upstreamDispatchAt,
          signal: upstreamAbortController.signal,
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
            !timedOut &&
            (clientDisconnected ||
              c.req.raw.signal.aborted ||
              upstreamAbortController.signal.aborted),
          onCancel: (reason) => {
            clientDisconnected = true;
            upstreamAbortController.abort(reason);
          },
          onComplete: (metrics) => {
            cleanupAbortLinks();

            if (reservation) {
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
                estimate.pricing,
                actualPromptTokens,
                actualCompletionTokens,
              );
              scheduleReconcile(actualTotalTokens, actualCostNanodollars);
            }

            return config.onStreamComplete?.({
              virtualKeyId: virtualKey.id,
              modelAlias: resolved.alias,
              provider: resolved.target.provider,
              upstreamModel: resolved.target.model,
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
        };
        if (retryAfter) {
          sseHeaders["Retry-After"] = retryAfter;
        }

        return c.newResponse(downstreamBody, result.status as never, sseHeaders);
      }

      cleanupAbortLinks();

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

      if (reservation) {
        const actualPromptTokens = result.usage?.prompt_tokens ?? estimate.estimatedPromptTokens;
        const actualCompletionTokens =
          result.usage?.completion_tokens ?? estimateChoiceTextTokens(result.body);
        const actualTotalTokens =
          result.usage?.total_tokens ?? actualPromptTokens + actualCompletionTokens;
        const actualCostNanodollars = calculateCostNanodollars(
          estimate.pricing,
          actualPromptTokens,
          actualCompletionTokens,
        );
        scheduleReconcile(actualTotalTokens, actualCostNanodollars);
      }

      c.header("X-Gateway-Cache", "MISS");
      return c.json(result.body, result.status as never);
    } catch (err) {
      cleanupAbortLinks();
      scheduleReconcile(0, 0);

      if (err instanceof ProviderAdapterError) {
        if (err.reason === "client_abort" || clientDisconnected || c.req.raw.signal.aborted) {
          if (err.reason !== "timeout" && !timedOut) {
            return c.body(null, 499 as never);
          }
        }

        if (err.retryAfter) {
          c.header("Retry-After", err.retryAfter);
        }

        c.header("X-Gateway-Cache", "MISS");
        return c.json(err.toOpenAiError(), err.status as never);
      }

      if (timedOut || (err instanceof DOMException && err.name === "TimeoutError")) {
        c.header("X-Gateway-Cache", "MISS");
        return c.json(
          openAiError("Upstream request timed out", "server_error", "upstream_timeout"),
          504,
        );
      }

      if (clientDisconnected || c.req.raw.signal.aborted) {
        return c.body(null, 499 as never);
      }

      const rawMessage =
        err instanceof Error ? err.message : "Failed to reach upstream LLM server";
      const safeMessage = sanitizeSecretStrings(rawMessage, secrets);

      c.header("X-Gateway-Cache", "MISS");
      return c.json(
        openAiError(
          `Upstream request failed: ${safeMessage}`,
          "server_error",
          "upstream_unreachable",
        ),
        502,
      );
    }
  };
}

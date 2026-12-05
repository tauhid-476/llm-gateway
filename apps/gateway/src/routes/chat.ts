import type { Context } from "hono";
import type { GatewayDatabase } from "../db.js";
import { openAiError, sanitizeSecretStrings } from "../errors.js";
import type { GatewayAuthVariables } from "../middleware/auth.js";
import {
  ProviderAdapterError,
  type OpenAiChatCompletionRequest,
  type ProviderRegistry,
} from "../providers/index.js";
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

export function createChatCompletionsHandler(config: ChatRouteConfig) {
  const secrets = (config.upstreamSecrets ?? []).filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );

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

    const passthroughHeaders = new Headers();
    for (const [key, value] of c.req.raw.headers.entries()) {
      const lower = key.toLowerCase();
      if (lower.startsWith("x-mock-") || lower === "x-request-id") {
        passthroughHeaders.set(key, value);
      }
    }

    const virtualKey = c.get("virtualKey");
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

    try {
      const upstreamDispatchAt = performance.now();

      const result = await adapter.chatCompletion({
        targetModel: resolved.target.model,
        body: body as OpenAiChatCompletionRequest,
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
        const downstreamBody = pipeSseResponseStream(result.stream, {
          upstreamDispatchAt,
          signal: upstreamAbortController.signal,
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
            return config.onStreamComplete?.({
              virtualKeyId: virtualKey.id,
              modelAlias: resolved.alias,
              provider: resolved.target.provider,
              upstreamModel: resolved.target.model,
              ...metrics,
            });
          },
        });

        return c.newResponse(downstreamBody, result.status as never, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });
      }

      cleanupAbortLinks();
      return c.json(result.body, result.status as never);
    } catch (err) {
      cleanupAbortLinks();

      if (err instanceof ProviderAdapterError) {
        if (err.reason === "client_abort" || clientDisconnected || c.req.raw.signal.aborted) {
          if (err.reason !== "timeout" && !timedOut) {
            return c.body(null, 499 as never);
          }
        }

        if (err.retryAfter) {
          c.header("Retry-After", err.retryAfter);
        }

        return c.json(err.toOpenAiError(), err.status as never);
      }

      if (timedOut || (err instanceof DOMException && err.name === "TimeoutError")) {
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

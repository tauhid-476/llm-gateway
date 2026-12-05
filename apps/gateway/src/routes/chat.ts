import type { Context } from "hono";
import type { GatewayDatabase } from "../db.js";
import { openAiError, sanitizeSecretStrings } from "../errors.js";
import type { GatewayAuthVariables } from "../middleware/auth.js";
import { resolveModelAlias, type ResolvedModelAlias } from "../routing/aliases.js";

export interface ChatRouteConfig {
  db: GatewayDatabase;
  mockLlmBaseUrl: string;
  upstreamTimeoutMs: number;
  upstreamSecrets?: Array<string | undefined>;
  fetchImpl?: typeof fetch;
}

interface ChatCompletionPayload {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  [key: string]: unknown;
}

export function createChatCompletionsHandler(config: ChatRouteConfig) {
  const fetchFn = config.fetchImpl ?? fetch;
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

    if (body.stream === true || c.req.header("x-mock-stream")?.toLowerCase() === "true") {
      return c.json(
        openAiError(
          "Streaming chat completions are not enabled in this walking skeleton",
          "invalid_request_error",
          "streaming_not_supported",
        ),
        501,
      );
    }

    if (resolved.target.provider !== "mock") {
      return c.json(
        openAiError(
          `Upstream provider '${resolved.target.provider}' is not supported yet`,
          "not_implemented_error",
          "provider_not_supported",
        ),
        501,
      );
    }

    const upstreamUrl = `${config.mockLlmBaseUrl}/v1/chat/completions`;
    const forwardHeaders = new Headers({
      "content-type": "application/json",
    });

    for (const [key, value] of c.req.raw.headers.entries()) {
      const lower = key.toLowerCase();
      if (lower.startsWith("x-mock-") || lower === "x-request-id") {
        forwardHeaders.set(key, value);
      }
    }

    const upstreamBody: ChatCompletionPayload = {
      ...body,
      model: resolved.target.model,
    };

    try {
      const signal = AbortSignal.any([
        c.req.raw.signal,
        AbortSignal.timeout(config.upstreamTimeoutMs),
      ]);

      const upstreamResponse = await fetchFn(upstreamUrl, {
        method: "POST",
        headers: forwardHeaders,
        body: JSON.stringify(upstreamBody),
        signal,
      });

      const retryAfter = upstreamResponse.headers.get("retry-after");
      if (retryAfter) {
        c.header("Retry-After", retryAfter);
      }

      const rawText = await upstreamResponse.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return c.json(
          openAiError(
            `Upstream returned non-JSON response (status ${upstreamResponse.status})`,
            "server_error",
            "upstream_invalid_response",
          ),
          502,
        );
      }

      const sanitizedPayload =
        secrets.length > 0
          ? JSON.parse(sanitizeSecretStrings(JSON.stringify(parsed), secrets))
          : parsed;

      return c.json(sanitizedPayload, upstreamResponse.status as never);
    } catch (err) {
      if (err instanceof DOMException && err.name === "TimeoutError") {
        return c.json(
          openAiError("Upstream request timed out", "server_error", "upstream_timeout"),
          504,
        );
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

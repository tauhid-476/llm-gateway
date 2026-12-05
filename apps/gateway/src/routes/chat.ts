import type { Context } from "hono";

export interface ChatRouteConfig {
  mockLlmBaseUrl: string;
  upstreamTimeoutMs: number;
  fetchImpl?: typeof fetch;
}

interface ChatCompletionPayload {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  [key: string]: unknown;
}

function openAiError(
  message: string,
  type: "invalid_request_error" | "server_error" | "not_implemented_error",
  code: string,
) {
  return {
    error: {
      message,
      type,
      param: null,
      code,
    },
  };
}

export function createChatCompletionsHandler(config: ChatRouteConfig) {
  const fetchFn = config.fetchImpl ?? fetch;

  return async (c: Context) => {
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
        ),
        400,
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

    try {
      const signal = AbortSignal.any([
        c.req.raw.signal,
        AbortSignal.timeout(config.upstreamTimeoutMs),
      ]);

      const upstreamResponse = await fetchFn(upstreamUrl, {
        method: "POST",
        headers: forwardHeaders,
        body: JSON.stringify(body),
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

      return c.json(parsed, upstreamResponse.status as never);
    } catch (err) {
      if (err instanceof DOMException && err.name === "TimeoutError") {
        return c.json(
          openAiError("Upstream request timed out", "server_error", "upstream_timeout"),
          504,
        );
      }

      const message = err instanceof Error ? err.message : "Failed to reach upstream LLM server";
      return c.json(
        openAiError(`Upstream request failed: ${message}`, "server_error", "upstream_unreachable"),
        502,
      );
    }
  };
}

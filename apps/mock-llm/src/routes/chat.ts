import { randomUUID } from "node:crypto";
import type { Context } from "hono";

interface ChatMessage {
  role: string;
  content: string | Array<{ type?: string; text?: string }>;
}

interface ChatCompletionRequestBody {
  model?: unknown;
  messages?: unknown;
  stream?: unknown;
  stream_options?: {
    include_usage?: unknown;
  };
  max_tokens?: unknown;
  temperature?: unknown;
}

function parseNonNegativeInt(value: string | undefined): number | null {
  if (!value) return null;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) return null;
  return parsed;
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!signal.aborted);
  if (signal.aborted) return Promise.resolve(false);

  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function extractTextContent(content: ChatMessage["content"]): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .filter(Boolean)
      .join(" ");
  }
  return "";
}

function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 1;
  return Math.max(1, Math.ceil(trimmed.length / 4));
}

function buildErrorPayload(status: number, customMessage?: string) {
  if (status === 429) {
    return {
      error: {
        message: customMessage ?? "Mock upstream rate limit exceeded (429)",
        type: "rate_limit_error",
        param: null,
        code: "rate_limit_exceeded",
      },
    };
  }

  return {
    error: {
      message: customMessage ?? `Mock upstream simulated error (${status})`,
      type: status >= 500 ? "server_error" : "invalid_request_error",
      param: null,
      code: status >= 500 ? "internal_server_error" : "bad_request",
    },
  };
}

export async function handleChatCompletions(c: Context): Promise<Response> {
  let body: ChatCompletionRequestBody;
  try {
    body = await c.req.json<ChatCompletionRequestBody>();
  } catch {
    return c.json(
      buildErrorPayload(400, "Invalid JSON in request body"),
      400,
    );
  }

  if (!body || typeof body !== "object" || !Array.isArray(body.messages) || body.messages.length === 0) {
    return c.json(
      buildErrorPayload(400, "'messages' must be a non-empty array"),
      400,
    );
  }

  const messages = body.messages as ChatMessage[];
  const model =
    typeof body.model === "string" && body.model.trim().length > 0
      ? body.model.trim()
      : "mock-gpt-4o-mini";

  const ttftMs = parseNonNegativeInt(c.req.header("x-mock-ttft-ms")) ?? 0;
  const chunkDelayMs = parseNonNegativeInt(c.req.header("x-mock-chunk-delay-ms")) ?? 5;
  const forcedStatusRaw = parseNonNegativeInt(c.req.header("x-mock-status"));
  const streamHeader = c.req.header("x-mock-stream")?.toLowerCase();

  const shouldStream =
    streamHeader === "true"
      ? true
      : streamHeader === "false"
        ? false
        : body.stream === true;

  if (forcedStatusRaw !== null && forcedStatusRaw >= 400 && forcedStatusRaw <= 599) {
    const ok = await sleepAbortable(ttftMs, c.req.raw.signal);
    if (!ok) {
      return c.body(null, 499 as never);
    }

    if (forcedStatusRaw === 429) {
      const retryAfter = c.req.header("x-mock-retry-after") ?? "1";
      c.header("Retry-After", retryAfter);
    }

    return c.json(
      buildErrorPayload(forcedStatusRaw, c.req.header("x-mock-error-message")),
      forcedStatusRaw as never,
    );
  }

  const customResponse = c.req.header("x-mock-response");
  const lastUserMessage = [...messages].reverse().find((m) => m.role === "user");
  const userText = lastUserMessage ? extractTextContent(lastUserMessage.content) : "";

  const assistantText =
    customResponse ??
    (userText
      ? `Mock response (${model}): ${userText}`
      : `Mock response (${model}): Hello! How can I help you today?`);

  const allPromptText = messages.map((m) => extractTextContent(m.content)).join("\n");
  const promptTokens =
    parseNonNegativeInt(c.req.header("x-mock-prompt-tokens")) ?? estimateTokens(allPromptText);
  const completionTokens =
    parseNonNegativeInt(c.req.header("x-mock-completion-tokens")) ?? estimateTokens(assistantText);
  const totalTokens = promptTokens + completionTokens;

  const id = `chatcmpl-mock-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);

  if (shouldStream) {
    const includeUsage = body.stream_options?.include_usage === true;
    const words = assistantText.split(/(\s+)/).filter((part) => part.length > 0);
    const encoder = new TextEncoder();
    const requestAbortController = new AbortController();
    const onReqAbort = () => requestAbortController.abort();
    c.req.raw.signal.addEventListener("abort", onReqAbort, { once: true });

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const enqueueEvent = (payload: unknown) => {
          if (requestAbortController.signal.aborted) return;
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`));
        };

        try {
          const ttftOk = await sleepAbortable(ttftMs, requestAbortController.signal);
          if (!ttftOk) return;

          enqueueEvent({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "" },
                finish_reason: null,
              },
            ],
          });

          for (const token of words) {
            if (requestAbortController.signal.aborted) return;
            if (chunkDelayMs > 0) {
              const ok = await sleepAbortable(chunkDelayMs, requestAbortController.signal);
              if (!ok) return;
            }
            enqueueEvent({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [
                {
                  index: 0,
                  delta: { content: token },
                  finish_reason: null,
                },
              ],
            });
          }

          if (requestAbortController.signal.aborted) return;

          enqueueEvent({
            id,
            object: "chat.completion.chunk",
            created,
            model,
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: "stop",
              },
            ],
          });

          if (includeUsage && !requestAbortController.signal.aborted) {
            enqueueEvent({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [],
              usage: {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: totalTokens,
              },
            });
          }

          if (!requestAbortController.signal.aborted) {
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          }
        } catch (err) {
          if (!requestAbortController.signal.aborted) {
            controller.error(err);
          }
        } finally {
          c.req.raw.signal.removeEventListener("abort", onReqAbort);
        }
      },
      cancel() {
        requestAbortController.abort();
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
      },
    });
  }

  if (ttftMs > 0) {
    const ok = await sleepAbortable(ttftMs, c.req.raw.signal);
    if (!ok) {
      return c.body(null, 499 as never);
    }
  }

  return c.json({
    id,
    object: "chat.completion",
    created,
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: assistantText,
        },
        finish_reason: "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: totalTokens,
    },
  });
}

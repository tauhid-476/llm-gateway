import { sanitizeSecretStrings } from "../errors.js";
import { injectStreamOptions } from "../streaming/sse.js";
import {
  isValidOpenAiErrorType,
  normalizeFetchError,
  normalizeHttpError,
  ProviderAdapterError,
  type ParsedUpstreamErrorDetails,
} from "./errors.js";
import type {
  OpenAiChatCompletionResponse,
  OpenAiUsage,
  ProviderAdapter,
  ProviderCompletionResult,
  ProviderExecuteRequest,
} from "./types.js";

export interface OpenAiCompatibleAdapterOptions {
  name: string;
  endpointUrl: string;
  apiKey?: string;
  requireApiKey?: boolean;
  forwardMockHeaders?: boolean;
  secrets: Array<string | undefined>;
  fetchImpl?: typeof fetch;
}

export interface OpenAiProviderConfig {
  baseUrl: string;
  apiKey?: string;
  secrets: Array<string | undefined>;
  fetchImpl?: typeof fetch;
}

function parseOpenAiErrorBody(rawText: string): ParsedUpstreamErrorDetails | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return undefined;
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return undefined;
  }

  const errorField = (parsed as Record<string, unknown>).error;
  if (!errorField || typeof errorField !== "object" || Array.isArray(errorField)) {
    return undefined;
  }

  const record = errorField as Record<string, unknown>;
  return {
    message: typeof record.message === "string" ? record.message : undefined,
    type: isValidOpenAiErrorType(record.type) ? record.type : undefined,
    code: typeof record.code === "string" ? record.code : undefined,
    param: typeof record.param === "string" || record.param === null ? record.param : undefined,
  };
}

function extractOpenAiUsage(candidate: unknown): OpenAiUsage | null {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return null;
  }
  const record = candidate as Record<string, unknown>;
  const promptTokens = record.prompt_tokens;
  const completionTokens = record.completion_tokens;
  const totalTokens = record.total_tokens;

  if (
    typeof promptTokens !== "number" ||
    !Number.isFinite(promptTokens) ||
    typeof completionTokens !== "number" ||
    !Number.isFinite(completionTokens)
  ) {
    return null;
  }

  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens:
      typeof totalTokens === "number" && Number.isFinite(totalTokens)
        ? totalTokens
        : promptTokens + completionTokens,
  };
}

function sanitizeJsonValue<T>(value: T, secrets: string[]): T {
  if (secrets.length === 0) {
    return value;
  }
  return JSON.parse(sanitizeSecretStrings(JSON.stringify(value), secrets)) as T;
}

export function createOpenAiCompatibleAdapter(
  options: OpenAiCompatibleAdapterOptions,
): ProviderAdapter {
  const defaultFetch = options.fetchImpl ?? fetch;
  const secrets = options.secrets.filter(
    (s): s is string => typeof s === "string" && s.length > 0,
  );

  return {
    name: options.name,

    async chatCompletion(request: ProviderExecuteRequest): Promise<ProviderCompletionResult> {
      if (options.requireApiKey && !options.apiKey) {
        throw new ProviderAdapterError({
          provider: options.name,
          status: 503,
          type: "server_error",
          code: "provider_not_configured",
          message: `Upstream provider '${options.name}' API key is not configured`,
          reason: "misconfigured",
          retryable: true,
        });
      }

      const fetchFn = request.fetchImpl ?? defaultFetch;
      const forwardHeaders = new Headers({
        "content-type": "application/json",
      });

      if (options.apiKey) {
        forwardHeaders.set("authorization", `Bearer ${options.apiKey}`);
      }

      for (const [key, value] of request.passthroughHeaders.entries()) {
        const lower = key.toLowerCase();
        if (lower === "x-request-id" || lower === "traceparent" || lower === "tracestate") {
          forwardHeaders.set(key, value);
        } else if (options.forwardMockHeaders && lower.startsWith("x-mock-")) {
          forwardHeaders.set(key, value);
        }
      }

      const mockStreamHeader = options.forwardMockHeaders
        ? request.passthroughHeaders.get("x-mock-stream")?.toLowerCase()
        : undefined;
      const effectiveStream =
        mockStreamHeader === "true"
          ? true
          : mockStreamHeader === "false"
            ? false
            : request.stream;

      let upstreamBody: Record<string, unknown> = {
        ...request.body,
        model: request.targetModel,
      };
      if (effectiveStream) {
        upstreamBody = injectStreamOptions(upstreamBody, "openai");
      }

      let upstreamResponse: Response;
      try {
        upstreamResponse = await fetchFn(options.endpointUrl, {
          method: "POST",
          headers: forwardHeaders,
          body: JSON.stringify(upstreamBody),
          signal: request.signal,
        });
      } catch (err) {
        throw normalizeFetchError(err, {
          provider: options.name,
          signal: request.signal,
          secrets,
        });
      }

      if (!upstreamResponse.ok) {
        let rawText = "";
        try {
          rawText = await upstreamResponse.text();
        } catch (err) {
          throw normalizeFetchError(err, {
            provider: options.name,
            signal: request.signal,
            secrets,
          });
        }

        throw normalizeHttpError({
          provider: options.name,
          status: upstreamResponse.status,
          headers: upstreamResponse.headers,
          rawText,
          secrets,
          parsed: parseOpenAiErrorBody(rawText),
        });
      }

      const contentType = upstreamResponse.headers.get("content-type")?.toLowerCase() ?? "";
      const isSseResponse = contentType.includes("text/event-stream");

      if (isSseResponse) {
        if (!upstreamResponse.body) {
          throw new ProviderAdapterError({
            provider: options.name,
            status: 502,
            type: "server_error",
            code: "upstream_invalid_response",
            message: "Upstream returned an empty streaming body",
            reason: "invalid_response",
            retryable: true,
          });
        }

        return {
          kind: "stream",
          status: upstreamResponse.status,
          headers: upstreamResponse.headers,
          stream: upstreamResponse.body,
        };
      }

      let rawText: string;
      try {
        rawText = await upstreamResponse.text();
      } catch (err) {
        throw normalizeFetchError(err, {
          provider: options.name,
          signal: request.signal,
          secrets,
        });
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new ProviderAdapterError({
          provider: options.name,
          status: 502,
          type: "server_error",
          code: "upstream_invalid_response",
          message: `Upstream returned non-JSON response (status ${upstreamResponse.status})`,
          reason: "invalid_response",
          retryable: true,
        });
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ProviderAdapterError({
          provider: options.name,
          status: 502,
          type: "server_error",
          code: "upstream_invalid_response",
          message: "Upstream returned malformed JSON completion payload",
          reason: "invalid_response",
          retryable: true,
        });
      }

      const sanitized = sanitizeJsonValue(parsed as OpenAiChatCompletionResponse, secrets);
      const usage = extractOpenAiUsage((sanitized as Record<string, unknown>).usage);

      return {
        kind: "json",
        status: upstreamResponse.status,
        headers: upstreamResponse.headers,
        body: sanitized,
        usage,
      };
    },
  };
}

export function createOpenAiAdapter(config: OpenAiProviderConfig): ProviderAdapter {
  const baseUrl = config.baseUrl.replace(/\/+$/, "");
  return createOpenAiCompatibleAdapter({
    name: "openai",
    endpointUrl: `${baseUrl}/chat/completions`,
    apiKey: config.apiKey,
    requireApiKey: true,
    forwardMockHeaders: false,
    secrets: [...config.secrets, config.apiKey],
    fetchImpl: config.fetchImpl,
  });
}

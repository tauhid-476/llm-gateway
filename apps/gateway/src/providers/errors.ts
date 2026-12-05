import {
  openAiError,
  sanitizeSecretStrings,
  type OpenAiErrorResponse,
  type OpenAiErrorType,
} from "../errors.js";

export type ProviderFailureReason =
  | "rate_limit"
  | "server_error"
  | "network_error"
  | "timeout"
  | "invalid_response"
  | "auth_error"
  | "client_error"
  | "client_abort"
  | "misconfigured";

export interface ProviderAdapterErrorOptions {
  provider: string;
  status: number;
  type: OpenAiErrorType;
  code: string;
  message: string;
  reason: ProviderFailureReason;
  retryable: boolean;
  param?: string | null;
  retryAfter?: string;
  upstreamStatus?: number;
  cause?: unknown;
}

export class ProviderAdapterError extends Error {
  readonly provider: string;
  readonly status: number;
  readonly type: OpenAiErrorType;
  readonly code: string;
  readonly param: string | null;
  readonly reason: ProviderFailureReason;
  readonly retryable: boolean;
  readonly retryAfter?: string;
  readonly upstreamStatus?: number;

  constructor(options: ProviderAdapterErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProviderAdapterError";
    this.provider = options.provider;
    this.status = options.status;
    this.type = options.type;
    this.code = options.code;
    this.param = options.param ?? null;
    this.reason = options.reason;
    this.retryable = options.retryable;
    this.retryAfter = options.retryAfter;
    this.upstreamStatus = options.upstreamStatus;
  }

  toOpenAiError(): OpenAiErrorResponse {
    return openAiError(this.message, this.type, this.code, this.param);
  }
}

const VALID_OPENAI_ERROR_TYPES = new Set<OpenAiErrorType>([
  "invalid_request_error",
  "authentication_error",
  "rate_limit_error",
  "server_error",
  "not_implemented_error",
]);

export function isValidOpenAiErrorType(value: unknown): value is OpenAiErrorType {
  return typeof value === "string" && VALID_OPENAI_ERROR_TYPES.has(value as OpenAiErrorType);
}

export function isTimeoutError(err: unknown, signal?: AbortSignal): boolean {
  if (err instanceof DOMException && err.name === "TimeoutError") {
    return true;
  }
  if (err instanceof Error && err.name === "TimeoutError") {
    return true;
  }
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof DOMException && reason.name === "TimeoutError") {
      return true;
    }
    if (reason instanceof Error && reason.name === "TimeoutError") {
      return true;
    }
  }
  return false;
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (isTimeoutError(err, signal)) {
    return false;
  }
  if (signal?.aborted) {
    return true;
  }
  if (err instanceof DOMException && err.name === "AbortError") {
    return true;
  }
  if (err instanceof Error && err.name === "AbortError") {
    return true;
  }
  return false;
}

export function normalizeFetchError(
  err: unknown,
  options: {
    provider: string;
    signal?: AbortSignal;
    secrets: Array<string | undefined>;
  },
): ProviderAdapterError {
  if (err instanceof ProviderAdapterError) {
    return err;
  }

  if (isTimeoutError(err, options.signal)) {
    return new ProviderAdapterError({
      provider: options.provider,
      status: 504,
      type: "server_error",
      code: "upstream_timeout",
      message: "Upstream request timed out",
      reason: "timeout",
      retryable: true,
      cause: err,
    });
  }

  if (isAbortError(err, options.signal)) {
    return new ProviderAdapterError({
      provider: options.provider,
      status: 499,
      type: "server_error",
      code: "client_closed_request",
      message: "Client closed request",
      reason: "client_abort",
      retryable: false,
      cause: err,
    });
  }

  const rawMessage =
    err instanceof Error && err.message.trim().length > 0
      ? err.message
      : "Failed to reach upstream provider";
  const safeMessage = sanitizeSecretStrings(rawMessage, options.secrets);

  return new ProviderAdapterError({
    provider: options.provider,
    status: 502,
    type: "server_error",
    code: "upstream_unreachable",
    message: `Upstream request failed: ${safeMessage}`,
    reason: "network_error",
    retryable: true,
    cause: err,
  });
}

export interface ParsedUpstreamErrorDetails {
  message?: string;
  type?: OpenAiErrorType;
  code?: string;
  param?: string | null;
}

export function normalizeHttpError(options: {
  provider: string;
  status: number;
  headers: Headers;
  rawText: string;
  secrets: Array<string | undefined>;
  parsed?: ParsedUpstreamErrorDetails;
}): ProviderAdapterError {
  const { provider, status, headers, rawText, secrets, parsed } = options;
  const retryAfter = headers.get("retry-after") ?? undefined;
  const fallbackMessage =
    rawText.trim().length > 0
      ? `Upstream '${provider}' returned HTTP ${status}: ${rawText.slice(0, 300)}`
      : `Upstream '${provider}' returned HTTP ${status}`;
  const rawMessage = parsed?.message && parsed.message.trim().length > 0 ? parsed.message : fallbackMessage;
  const message = sanitizeSecretStrings(rawMessage, secrets);

  if (status === 429) {
    return new ProviderAdapterError({
      provider,
      status: 429,
      upstreamStatus: status,
      type: "rate_limit_error",
      code: parsed?.code ?? "rate_limit_exceeded",
      param: parsed?.param ?? null,
      message,
      reason: "rate_limit",
      retryable: true,
      retryAfter,
    });
  }

  if (status >= 500) {
    return new ProviderAdapterError({
      provider,
      status,
      upstreamStatus: status,
      type: "server_error",
      code: parsed?.code ?? "upstream_error",
      param: parsed?.param ?? null,
      message,
      reason: "server_error",
      retryable: true,
      retryAfter,
    });
  }

  if (status === 401 || status === 403) {
    return new ProviderAdapterError({
      provider,
      status: 502,
      upstreamStatus: status,
      type: "authentication_error",
      code: parsed?.code ?? "upstream_auth_error",
      param: parsed?.param ?? null,
      message,
      reason: "auth_error",
      retryable: false,
      retryAfter,
    });
  }

  return new ProviderAdapterError({
    provider,
    status,
    upstreamStatus: status,
    type: parsed?.type && isValidOpenAiErrorType(parsed.type)
      ? parsed.type
      : "invalid_request_error",
    code: parsed?.code ?? "upstream_bad_request",
    param: parsed?.param ?? null,
    message,
    reason: "client_error",
    retryable: false,
    retryAfter,
  });
}

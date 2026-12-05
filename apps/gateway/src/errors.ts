export type OpenAiErrorType =
  | "invalid_request_error"
  | "authentication_error"
  | "rate_limit_error"
  | "server_error"
  | "not_implemented_error";

export interface OpenAiErrorResponse {
  error: {
    message: string;
    type: OpenAiErrorType;
    param: string | null;
    code: string;
  };
}

export function openAiError(
  message: string,
  type: OpenAiErrorType,
  code: string,
  param: string | null = null,
): OpenAiErrorResponse {
  return {
    error: {
      message,
      type,
      param,
      code,
    },
  };
}

export function sanitizeSecretStrings(text: string, secrets: Array<string | undefined>): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret && secret.length > 0) {
      sanitized = sanitized.replaceAll(secret, "[REDACTED]");
    }
  }
  return sanitized;
}

import type { MiddlewareHandler } from "hono";
import { authenticateVirtualKey, type AuthenticatedVirtualKey } from "../auth/virtual-keys.js";
import type { GatewayDatabase } from "../db.js";
import { openAiError } from "../errors.js";
import type { RequestLogger } from "../logging/index.js";

export interface GatewayAuthVariables {
  virtualKey: AuthenticatedVirtualKey;
  requestStartedAt?: number;
}

export interface VirtualKeyAuthMiddlewareOptions {
  requestLogger?: RequestLogger;
}

export function createVirtualKeyAuthMiddleware(
  db: GatewayDatabase,
  options?: VirtualKeyAuthMiddlewareOptions,
): MiddlewareHandler<{ Variables: GatewayAuthVariables }> {
  return async (c, next) => {
    const requestStartedAt = performance.now();
    c.set("requestStartedAt", requestStartedAt);

    const logAuthFailure = (statusCode: number, errorCode: string) => {
      options?.requestLogger?.enqueue({
        virtualKeyId: null,
        modelAlias: null,
        resolvedProvider: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        totalLatencyMs: Math.max(0, performance.now() - requestStartedAt),
        statusCode,
        cacheHit: false,
        fallbackCount: 0,
        stream: false,
        errorCode,
      });
    };

    try {
      const result = await authenticateVirtualKey(db, c.req.header("authorization"));

      if (!result.ok) {
        c.header("WWW-Authenticate", "Bearer");

        if (result.reason === "missing_or_malformed_header") {
          logAuthFailure(401, "missing_api_key");
          return c.json(
            openAiError(
              "Missing or malformed Authorization header. Expected 'Authorization: Bearer <virtual-key>'.",
              "invalid_request_error",
              "missing_api_key",
            ),
            401,
          );
        }

        logAuthFailure(401, "invalid_api_key");
        return c.json(
          openAiError(
            "Invalid or revoked API key provided.",
            "invalid_request_error",
            "invalid_api_key",
          ),
          401,
        );
      }

      c.set("virtualKey", result.virtualKey);
      await next();
    } catch {
      logAuthFailure(503, "auth_unavailable");
      return c.json(
        openAiError(
          "Authentication service is temporarily unavailable",
          "server_error",
          "auth_unavailable",
        ),
        503,
      );
    }
  };
}

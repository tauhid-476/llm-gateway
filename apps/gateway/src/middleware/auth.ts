import { context, SpanKind, SpanStatusCode, trace, type Context } from "@opentelemetry/api";
import type { MiddlewareHandler } from "hono";
import { authenticateVirtualKey, type AuthenticatedVirtualKey } from "../auth/virtual-keys.js";
import type { GatewayDatabase } from "../db.js";
import { openAiError } from "../errors.js";
import type { RequestLogger } from "../logging/index.js";
import type { GatewayTelemetry, ManagedSpan } from "../observability/index.js";

export interface GatewayAuthVariables {
  virtualKey: AuthenticatedVirtualKey;
  requestStartedAt?: number;
  traceContext?: Context;
  rootSpan?: ManagedSpan;
  deferRootSpanEnd?: boolean;
}

export interface VirtualKeyAuthMiddlewareOptions {
  requestLogger?: RequestLogger;
  telemetry?: GatewayTelemetry;
}

export function createVirtualKeyAuthMiddleware(
  db: GatewayDatabase,
  options?: VirtualKeyAuthMiddlewareOptions,
): MiddlewareHandler<{ Variables: GatewayAuthVariables }> {
  return async (c, next) => {
    const requestStartedAt = c.get("requestStartedAt") ?? performance.now();
    c.set("requestStartedAt", requestStartedAt);

    const logAuthFailure = (statusCode: number, errorCode: string) => {
      const elapsedMs = Math.max(0, performance.now() - requestStartedAt);
      options?.requestLogger?.enqueue({
        virtualKeyId: null,
        modelAlias: null,
        resolvedProvider: null,
        inputTokens: 0,
        outputTokens: 0,
        estimatedCostNanodollars: 0,
        ttftMs: null,
        totalLatencyMs: elapsedMs,
        statusCode,
        cacheHit: false,
        fallbackCount: 0,
        stream: false,
        errorCode,
      });
      options?.telemetry?.metrics.recordRequest({
        route: "/v1/chat/completions",
        method: c.req.method,
        statusCode,
        provider: null,
        modelAlias: null,
        cacheHit: false,
        stream: false,
        durationSeconds: elapsedMs / 1000,
      });
    };

    const parentContext = c.get("traceContext") ?? context.active();
    const authSpan = options?.telemetry?.tracing.tracer.startSpan(
      "gateway.auth",
      {
        kind: SpanKind.INTERNAL,
      },
      parentContext,
    );
    const authContext = authSpan ? trace.setSpan(parentContext, authSpan) : parentContext;

    let authResult: Awaited<ReturnType<typeof authenticateVirtualKey>>;
    try {
      authResult = await context.with(authContext, () =>
        authenticateVirtualKey(db, c.req.header("authorization")),
      );
    } catch (err) {
      if (err instanceof Error) {
        authSpan?.recordException(err);
      }
      authSpan?.setAttributes({
        "gateway.auth.authenticated": false,
        "gateway.auth.reason": "error",
      });
      authSpan?.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : "auth_unavailable",
      });
      authSpan?.end();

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

    if (!authResult.ok) {
      c.header("WWW-Authenticate", "Bearer");
      authSpan?.setAttributes({
        "gateway.auth.authenticated": false,
        "gateway.auth.reason": authResult.reason,
      });
      authSpan?.setStatus({
        code: SpanStatusCode.ERROR,
        message: authResult.reason,
      });
      authSpan?.end();

      if (authResult.reason === "missing_or_malformed_header") {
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

    authSpan?.setAttributes({
      "gateway.auth.authenticated": true,
      "gateway.auth.reason": "ok",
      "gateway.virtual_key.id": authResult.virtualKey.id,
      "gateway.virtual_key.prefix": authResult.virtualKey.keyPrefix,
    });
    authSpan?.setStatus({ code: SpanStatusCode.OK });
    authSpan?.end();

    c.set("virtualKey", authResult.virtualKey);
    await next();
  };
}

import type { MiddlewareHandler } from "hono";
import { authenticateVirtualKey, type AuthenticatedVirtualKey } from "../auth/virtual-keys.js";
import type { GatewayDatabase } from "../db.js";
import { openAiError } from "../errors.js";

export interface GatewayAuthVariables {
  virtualKey: AuthenticatedVirtualKey;
}

export function createVirtualKeyAuthMiddleware(
  db: GatewayDatabase,
): MiddlewareHandler<{ Variables: GatewayAuthVariables }> {
  return async (c, next) => {
    try {
      const result = await authenticateVirtualKey(db, c.req.header("authorization"));

      if (!result.ok) {
        c.header("WWW-Authenticate", "Bearer");

        if (result.reason === "missing_or_malformed_header") {
          return c.json(
            openAiError(
              "Missing or malformed Authorization header. Expected 'Authorization: Bearer <virtual-key>'.",
              "invalid_request_error",
              "missing_api_key",
            ),
            401,
          );
        }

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

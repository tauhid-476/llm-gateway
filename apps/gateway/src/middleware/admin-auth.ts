import { createHash, timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import { parseBearerToken } from "../auth/virtual-keys.js";
import { openAiError } from "../errors.js";

function timingSafeMatches(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function extractAdminCredential(
  authorizationHeader: string | undefined,
  adminKeyHeader: string | undefined,
): string | null {
  if (authorizationHeader !== undefined) {
    return parseBearerToken(authorizationHeader);
  }
  const trimmed = adminKeyHeader?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function createAdminAuthMiddleware(adminApiKey?: string): MiddlewareHandler {
  const expectedKey = adminApiKey?.trim();

  return async (c, next) => {
    if (!expectedKey) {
      c.header("WWW-Authenticate", "Bearer");
      return c.json(
        openAiError(
          "Admin API authentication is not configured or credentials are invalid.",
          "authentication_error",
          "invalid_admin_api_key",
        ),
        401,
      );
    }

    const credential = extractAdminCredential(
      c.req.header("authorization"),
      c.req.header("x-admin-api-key") ?? c.req.header("x-admin-key"),
    );

    if (!credential || !timingSafeMatches(credential, expectedKey)) {
      c.header("WWW-Authenticate", "Bearer");
      return c.json(
        openAiError(
          "Missing or invalid ADMIN_API_KEY credentials.",
          "authentication_error",
          "invalid_admin_api_key",
        ),
        401,
      );
    }

    await next();
  };
}

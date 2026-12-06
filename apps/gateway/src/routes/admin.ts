import { Hono } from "hono";
import {
  createVirtualKeyRecord,
  getVirtualKeyById,
  listVirtualKeys,
  revokeVirtualKeyById,
  toPublicVirtualKey,
  updateVirtualKey,
  type VirtualKeyPublicRecord,
} from "../auth/virtual-keys.js";
import type { GatewayConfig } from "../config.js";
import type { GatewayDatabase } from "../db.js";
import type { AliasTarget } from "../db/schema.js";
import { openAiError } from "../errors.js";
import type { ProviderRegistry } from "../providers/index.js";
import type { RateLimitUsageSnapshot, RedisRateLimiter } from "../ratelimit/index.js";
import type { CircuitBreakerRegistry } from "../resilience/index.js";
import {
  createModelAliasRecord,
  deleteModelAliasByIdentifier,
  getModelAliasByIdentifier,
  isUuid,
  listModelAliases,
  toPublicModelAlias,
  updateModelAliasByIdentifier,
} from "../routing/aliases.js";

export interface AdminRoutesDependencies {
  db: GatewayDatabase;
  config: GatewayConfig;
  providers: ProviderRegistry;
  rateLimiter?: RedisRateLimiter;
  circuitBreakers?: CircuitBreakerRegistry;
}

export interface AdminVirtualKeyResponse extends VirtualKeyPublicRecord {
  usage?: RateLimitUsageSnapshot;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseOptionalPositiveInt(
  value: unknown,
  field: string,
): { ok: true; value: number | null | undefined } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null || value === "") {
    return { ok: true, value: null };
  }
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    return { ok: false, message: `'${field}' must be a positive integer or null.` };
  }
  return { ok: true, value };
}

function parseOptionalUsdBudget(
  value: unknown,
): { ok: true; value: string | number | null | undefined } | { ok: false; message: string } {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (value === null) {
    return { ok: true, value: null };
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      return { ok: false, message: "'usdBudgetLimit' must be a non-negative finite number or null." };
    }
    return { ok: true, value };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return { ok: true, value: null };
    }
    if (!/^\d+(?:\.\d+)?$/.test(trimmed) || !Number.isFinite(Number(trimmed))) {
      return {
        ok: false,
        message: "'usdBudgetLimit' must be a non-negative decimal string or null.",
      };
    }
    return { ok: true, value: trimmed };
  }
  return { ok: false, message: "'usdBudgetLimit' must be a non-negative number, string, or null." };
}

function validateTargets(
  value: unknown,
  providers: ProviderRegistry,
): { ok: true; targets: AliasTarget[] } | { ok: false; message: string } {
  if (!Array.isArray(value) || value.length === 0) {
    return { ok: false, message: "'targets' must be a non-empty array of { provider, model }." };
  }

  const supported = providers.list();
  const normalized: AliasTarget[] = [];

  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (!isPlainObject(item)) {
      return { ok: false, message: `'targets[${i}]' must be an object with 'provider' and 'model'.` };
    }
    if (typeof item.provider !== "string" || item.provider.trim().length === 0) {
      return { ok: false, message: `'targets[${i}].provider' must be a non-empty string.` };
    }
    const provider = item.provider.trim();
    if (!providers.has(provider)) {
      return {
        ok: false,
        message: `Unsupported provider '${provider}' at targets[${i}]. Supported providers: ${supported.join(", ")}.`,
      };
    }
    if (typeof item.model !== "string" || item.model.trim().length === 0) {
      return { ok: false, message: `'targets[${i}].model' must be a non-empty string.` };
    }
    normalized.push({
      provider,
      model: item.model.trim(),
    });
  }

  return { ok: true, targets: normalized };
}

async function attachUsage(
  key: VirtualKeyPublicRecord,
  rateLimiter?: RedisRateLimiter,
): Promise<AdminVirtualKeyResponse> {
  if (!rateLimiter) {
    return key;
  }
  try {
    const usage = await rateLimiter.getUsageSnapshot(key.id);
    return { ...key, usage };
  } catch {
    return key;
  }
}

export function createAdminRoutes(deps: AdminRoutesDependencies): Hono {
  const admin = new Hono();

  admin.get("/session", (c) => {
    return c.json({ ok: true });
  });

  admin.get("/keys", async (c) => {
    const statusParam = c.req.query("status");
    if (statusParam !== undefined && statusParam !== "active" && statusParam !== "revoked") {
      return c.json(
        openAiError(
          "Invalid 'status' filter. Expected 'active' or 'revoked'.",
          "invalid_request_error",
          "invalid_query",
          "status",
        ),
        400,
      );
    }

    const rows = await listVirtualKeys(deps.db, statusParam ? { status: statusParam } : undefined);
    const keys = await Promise.all(
      rows.map((row) => attachUsage(toPublicVirtualKey(row), deps.rateLimiter)),
    );

    return c.json({ keys });
  });

  admin.post("/keys", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        openAiError("Request body must be valid JSON.", "invalid_request_error", "invalid_json"),
        400,
      );
    }

    if (!isPlainObject(body)) {
      return c.json(
        openAiError("Request body must be a JSON object.", "invalid_request_error", "invalid_body"),
        400,
      );
    }

    if (typeof body.name !== "string" || body.name.trim().length === 0) {
      return c.json(
        openAiError(
          "'name' is required and must be a non-empty string.",
          "invalid_request_error",
          "invalid_name",
          "name",
        ),
        400,
      );
    }
    const name = body.name.trim();
    if (name.length > 120) {
      return c.json(
        openAiError(
          "'name' must be 120 characters or fewer.",
          "invalid_request_error",
          "invalid_name",
          "name",
        ),
        400,
      );
    }

    const rpm = parseOptionalPositiveInt(body.rpmLimit, "rpmLimit");
    if (!rpm.ok) {
      return c.json(
        openAiError(rpm.message, "invalid_request_error", "invalid_rpm_limit", "rpmLimit"),
        400,
      );
    }

    const tpm = parseOptionalPositiveInt(body.tpmLimit, "tpmLimit");
    if (!tpm.ok) {
      return c.json(
        openAiError(tpm.message, "invalid_request_error", "invalid_tpm_limit", "tpmLimit"),
        400,
      );
    }

    const usd = parseOptionalUsdBudget(body.usdBudgetLimit);
    if (!usd.ok) {
      return c.json(
        openAiError(usd.message, "invalid_request_error", "invalid_usd_budget", "usdBudgetLimit"),
        400,
      );
    }

    const { record, rawKey } = await createVirtualKeyRecord(deps.db, {
      name,
      rpmLimit: rpm.value ?? null,
      tpmLimit: tpm.value ?? null,
      usdBudgetLimit: usd.value ?? null,
    });

    const key = await attachUsage(toPublicVirtualKey(record), deps.rateLimiter);
    return c.json({ key, rawKey }, 201);
  });

  admin.get("/keys/:id", async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) {
      return c.json(
        openAiError("Invalid virtual key ID.", "invalid_request_error", "invalid_id", "id"),
        400,
      );
    }

    const row = await getVirtualKeyById(deps.db, id);
    if (!row) {
      return c.json(
        openAiError("Virtual key not found.", "invalid_request_error", "key_not_found", "id"),
        404,
      );
    }

    const key = await attachUsage(toPublicVirtualKey(row), deps.rateLimiter);
    return c.json({ key });
  });

  admin.patch("/keys/:id", async (c) => {
    const id = c.req.param("id");
    if (!isUuid(id)) {
      return c.json(
        openAiError("Invalid virtual key ID.", "invalid_request_error", "invalid_id", "id"),
        400,
      );
    }

    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        openAiError("Request body must be valid JSON.", "invalid_request_error", "invalid_json"),
        400,
      );
    }

    if (!isPlainObject(body)) {
      return c.json(
        openAiError("Request body must be a JSON object.", "invalid_request_error", "invalid_body"),
        400,
      );
    }

    let name: string | undefined;
    if (body.name !== undefined) {
      if (typeof body.name !== "string" || body.name.trim().length === 0 || body.name.trim().length > 120) {
        return c.json(
          openAiError(
            "'name' must be a non-empty string (max 120 chars).",
            "invalid_request_error",
            "invalid_name",
            "name",
          ),
          400,
        );
      }
      name = body.name.trim();
    }

    const rpm = parseOptionalPositiveInt(body.rpmLimit, "rpmLimit");
    if (!rpm.ok) {
      return c.json(
        openAiError(rpm.message, "invalid_request_error", "invalid_rpm_limit", "rpmLimit"),
        400,
      );
    }

    const tpm = parseOptionalPositiveInt(body.tpmLimit, "tpmLimit");
    if (!tpm.ok) {
      return c.json(
        openAiError(tpm.message, "invalid_request_error", "invalid_tpm_limit", "tpmLimit"),
        400,
      );
    }

    const usd = parseOptionalUsdBudget(body.usdBudgetLimit);
    if (!usd.ok) {
      return c.json(
        openAiError(usd.message, "invalid_request_error", "invalid_usd_budget", "usdBudgetLimit"),
        400,
      );
    }

    if (
      name === undefined &&
      rpm.value === undefined &&
      tpm.value === undefined &&
      usd.value === undefined
    ) {
      return c.json(
        openAiError(
          "Provide at least one field to update ('name', 'rpmLimit', 'tpmLimit', or 'usdBudgetLimit').",
          "invalid_request_error",
          "empty_update",
        ),
        400,
      );
    }

    const updated = await updateVirtualKey(deps.db, id, {
      name,
      rpmLimit: rpm.value,
      tpmLimit: tpm.value,
      usdBudgetLimit: usd.value,
    });

    if (!updated) {
      return c.json(
        openAiError("Virtual key not found.", "invalid_request_error", "key_not_found", "id"),
        404,
      );
    }

    const key = await attachUsage(toPublicVirtualKey(updated), deps.rateLimiter);
    return c.json({ key });
  });

  const handleRevoke = async (id: string) => {
    if (!isUuid(id)) {
      return {
        status: 400 as const,
        body: openAiError("Invalid virtual key ID.", "invalid_request_error", "invalid_id", "id"),
      };
    }

    const revoked = await revokeVirtualKeyById(deps.db, id);
    if (!revoked) {
      return {
        status: 404 as const,
        body: openAiError("Virtual key not found.", "invalid_request_error", "key_not_found", "id"),
      };
    }

    return {
      status: 200 as const,
      body: { key: toPublicVirtualKey(revoked) },
    };
  };

  admin.post("/keys/:id/revoke", async (c) => {
    const result = await handleRevoke(c.req.param("id"));
    return c.json(result.body, result.status);
  });

  admin.delete("/keys/:id", async (c) => {
    const result = await handleRevoke(c.req.param("id"));
    return c.json(result.body, result.status);
  });

  admin.get("/policies", async (c) => {
    const rows = await listModelAliases(deps.db);
    return c.json({ policies: rows.map(toPublicModelAlias) });
  });

  admin.get("/policies/:identifier", async (c) => {
    const identifier = decodeURIComponent(c.req.param("identifier"));
    const row = await getModelAliasByIdentifier(deps.db, identifier);
    if (!row) {
      return c.json(
        openAiError("Model alias policy not found.", "invalid_request_error", "policy_not_found"),
        404,
      );
    }
    return c.json({ policy: toPublicModelAlias(row) });
  });

  admin.post("/policies", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        openAiError("Request body must be valid JSON.", "invalid_request_error", "invalid_json"),
        400,
      );
    }

    if (!isPlainObject(body)) {
      return c.json(
        openAiError("Request body must be a JSON object.", "invalid_request_error", "invalid_body"),
        400,
      );
    }

    if (typeof body.alias !== "string" || body.alias.trim().length === 0 || /\s/.test(body.alias.trim())) {
      return c.json(
        openAiError(
          "'alias' must be a non-empty string without whitespace.",
          "invalid_request_error",
          "invalid_alias",
          "alias",
        ),
        400,
      );
    }
    const alias = body.alias.trim();

    const targetsResult = validateTargets(body.targets, deps.providers);
    if (!targetsResult.ok) {
      return c.json(
        openAiError(targetsResult.message, "invalid_request_error", "invalid_targets", "targets"),
        400,
      );
    }

    let ttftTimeoutMs = 5000;
    if (body.ttftTimeoutMs !== undefined) {
      if (
        typeof body.ttftTimeoutMs !== "number" ||
        !Number.isInteger(body.ttftTimeoutMs) ||
        body.ttftTimeoutMs < 1
      ) {
        return c.json(
          openAiError(
            "'ttftTimeoutMs' must be a positive integer.",
            "invalid_request_error",
            "invalid_ttft_timeout",
            "ttftTimeoutMs",
          ),
          400,
        );
      }
      ttftTimeoutMs = body.ttftTimeoutMs;
    }

    let isActive = true;
    if (body.isActive !== undefined) {
      if (typeof body.isActive !== "boolean") {
        return c.json(
          openAiError(
            "'isActive' must be a boolean.",
            "invalid_request_error",
            "invalid_is_active",
            "isActive",
          ),
          400,
        );
      }
      isActive = body.isActive;
    }

    let description: string | null = null;
    if (body.description !== undefined && body.description !== null) {
      if (typeof body.description !== "string") {
        return c.json(
          openAiError(
            "'description' must be a string or null.",
            "invalid_request_error",
            "invalid_description",
            "description",
          ),
          400,
        );
      }
      const trimmedDesc = body.description.trim();
      description = trimmedDesc.length > 0 ? trimmedDesc : null;
    }

    const existing = await getModelAliasByIdentifier(deps.db, alias);
    if (existing) {
      return c.json(
        openAiError(
          `Model alias '${alias}' already exists.`,
          "invalid_request_error",
          "alias_already_exists",
          "alias",
        ),
        409,
      );
    }

    const created = await createModelAliasRecord(deps.db, {
      alias,
      targets: targetsResult.targets,
      ttftTimeoutMs,
      isActive,
      description,
    });

    return c.json({ policy: toPublicModelAlias(created) }, 201);
  });

  const handlePolicyUpdate = async (identifier: string, rawBody: unknown) => {
    if (!isPlainObject(rawBody)) {
      return {
        status: 400 as const,
        body: openAiError("Request body must be a JSON object.", "invalid_request_error", "invalid_body"),
      };
    }

    let targets: AliasTarget[] | undefined;
    if (rawBody.targets !== undefined) {
      const targetsResult = validateTargets(rawBody.targets, deps.providers);
      if (!targetsResult.ok) {
        return {
          status: 400 as const,
          body: openAiError(
            targetsResult.message,
            "invalid_request_error",
            "invalid_targets",
            "targets",
          ),
        };
      }
      targets = targetsResult.targets;
    }

    let ttftTimeoutMs: number | undefined;
    if (rawBody.ttftTimeoutMs !== undefined) {
      if (
        typeof rawBody.ttftTimeoutMs !== "number" ||
        !Number.isInteger(rawBody.ttftTimeoutMs) ||
        rawBody.ttftTimeoutMs < 1
      ) {
        return {
          status: 400 as const,
          body: openAiError(
            "'ttftTimeoutMs' must be a positive integer.",
            "invalid_request_error",
            "invalid_ttft_timeout",
            "ttftTimeoutMs",
          ),
        };
      }
      ttftTimeoutMs = rawBody.ttftTimeoutMs;
    }

    let isActive: boolean | undefined;
    if (rawBody.isActive !== undefined) {
      if (typeof rawBody.isActive !== "boolean") {
        return {
          status: 400 as const,
          body: openAiError(
            "'isActive' must be a boolean.",
            "invalid_request_error",
            "invalid_is_active",
            "isActive",
          ),
        };
      }
      isActive = rawBody.isActive;
    }

    let description: string | null | undefined;
    if (rawBody.description !== undefined) {
      if (rawBody.description === null) {
        description = null;
      } else if (typeof rawBody.description === "string") {
        const trimmedDesc = rawBody.description.trim();
        description = trimmedDesc.length > 0 ? trimmedDesc : null;
      } else {
        return {
          status: 400 as const,
          body: openAiError(
            "'description' must be a string or null.",
            "invalid_request_error",
            "invalid_description",
            "description",
          ),
        };
      }
    }

    if (
      targets === undefined &&
      ttftTimeoutMs === undefined &&
      isActive === undefined &&
      description === undefined
    ) {
      return {
        status: 400 as const,
        body: openAiError(
          "Provide at least one field to update ('targets', 'ttftTimeoutMs', 'isActive', or 'description').",
          "invalid_request_error",
          "empty_update",
        ),
      };
    }

    const updated = await updateModelAliasByIdentifier(deps.db, identifier, {
      targets,
      ttftTimeoutMs,
      isActive,
      description,
    });

    if (!updated) {
      return {
        status: 404 as const,
        body: openAiError(
          "Model alias policy not found.",
          "invalid_request_error",
          "policy_not_found",
        ),
      };
    }

    return {
      status: 200 as const,
      body: { policy: toPublicModelAlias(updated) },
    };
  };

  admin.patch("/policies/:identifier", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        openAiError("Request body must be valid JSON.", "invalid_request_error", "invalid_json"),
        400,
      );
    }

    const identifier = decodeURIComponent(c.req.param("identifier"));
    const result = await handlePolicyUpdate(identifier, body);
    return c.json(result.body, result.status);
  });

  admin.put("/policies/:identifier", async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json(
        openAiError("Request body must be valid JSON.", "invalid_request_error", "invalid_json"),
        400,
      );
    }

    const identifier = decodeURIComponent(c.req.param("identifier"));
    const result = await handlePolicyUpdate(identifier, body);
    return c.json(result.body, result.status);
  });

  admin.delete("/policies/:identifier", async (c) => {
    const identifier = decodeURIComponent(c.req.param("identifier"));
    const deleted = await deleteModelAliasByIdentifier(deps.db, identifier);
    if (!deleted) {
      return c.json(
        openAiError("Model alias policy not found.", "invalid_request_error", "policy_not_found"),
        404,
      );
    }
    return c.json({ deleted: true, policy: toPublicModelAlias(deleted) });
  });

  admin.get("/providers", (c) => {
    const items = deps.providers.list().map((name) => {
      const configured =
        name === "mock"
          ? true
          : name === "openai"
            ? Boolean(deps.config.openaiApiKey)
            : name === "gemini"
              ? Boolean(deps.config.geminiApiKey)
              : true;

      return {
        name,
        configured,
        circuitBreaker: deps.circuitBreakers?.getSnapshot(name) ?? null,
      };
    });

    return c.json({ providers: items });
  });

  admin.post("/providers/:provider/reset", (c) => {
    const provider = c.req.param("provider");
    if (!deps.providers.has(provider)) {
      return c.json(
        openAiError(
          `Unknown provider '${provider}'.`,
          "invalid_request_error",
          "provider_not_found",
          "provider",
        ),
        404,
      );
    }

    deps.circuitBreakers?.reset(provider);
    return c.json({
      provider,
      circuitBreaker: deps.circuitBreakers?.getSnapshot(provider) ?? null,
    });
  });

  return admin;
}

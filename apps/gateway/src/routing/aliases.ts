import { and, asc, eq } from "drizzle-orm";
import type { GatewayDatabase } from "../db.js";
import { modelAliases, type AliasTarget, type ModelAlias } from "../db/schema.js";

export interface ResolvedModelAlias {
  id: string;
  alias: string;
  target: AliasTarget;
  targets: AliasTarget[];
  ttftTimeoutMs: number;
}

export interface ModelAliasPolicyRecord {
  id: string;
  alias: string;
  targets: AliasTarget[];
  ttftTimeoutMs: number;
  isActive: boolean;
  description: string | null;
  createdAt: string;
  updatedAt: string;
}

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
  return UUID_REGEX.test(value.trim());
}

export function toPublicModelAlias(row: ModelAlias): ModelAliasPolicyRecord {
  return {
    id: row.id,
    alias: row.alias,
    targets: Array.isArray(row.targets) ? row.targets : [],
    ttftTimeoutMs: row.ttftTimeoutMs,
    isActive: row.isActive,
    description: row.description ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function isValidAliasTarget(candidate: unknown): candidate is AliasTarget {
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return false;
  }
  const obj = candidate as Record<string, unknown>;
  return (
    typeof obj.provider === "string" &&
    obj.provider.trim().length > 0 &&
    typeof obj.model === "string" &&
    obj.model.trim().length > 0
  );
}

export async function resolveModelAlias(
  db: GatewayDatabase,
  rawAlias: string,
): Promise<ResolvedModelAlias | null> {
  const aliasName = rawAlias.trim();
  if (!aliasName) {
    return null;
  }

  const [row] = await db
    .select({
      id: modelAliases.id,
      alias: modelAliases.alias,
      targets: modelAliases.targets,
      ttftTimeoutMs: modelAliases.ttftTimeoutMs,
    })
    .from(modelAliases)
    .where(and(eq(modelAliases.alias, aliasName), eq(modelAliases.isActive, true)))
    .limit(1);

  if (!row || !Array.isArray(row.targets)) {
    return null;
  }

  const validTargets = row.targets.filter(isValidAliasTarget);
  const primaryTarget = validTargets[0];
  if (!primaryTarget) {
    return null;
  }

  return {
    id: row.id,
    alias: row.alias,
    target: {
      provider: primaryTarget.provider.trim(),
      model: primaryTarget.model.trim(),
    },
    targets: validTargets.map((target) => ({
      provider: target.provider.trim(),
      model: target.model.trim(),
    })),
    ttftTimeoutMs: row.ttftTimeoutMs,
  };
}

export async function listModelAliases(db: GatewayDatabase): Promise<ModelAlias[]> {
  return db.select().from(modelAliases).orderBy(asc(modelAliases.alias));
}

export async function getModelAliasByIdentifier(
  db: GatewayDatabase,
  identifier: string,
): Promise<ModelAlias | null> {
  const trimmed = identifier.trim();
  if (!trimmed) {
    return null;
  }

  const condition = isUuid(trimmed)
    ? eq(modelAliases.id, trimmed)
    : eq(modelAliases.alias, trimmed);

  const [row] = await db.select().from(modelAliases).where(condition).limit(1);
  return row ?? null;
}

export interface CreateModelAliasInput {
  alias: string;
  targets: AliasTarget[];
  ttftTimeoutMs?: number;
  isActive?: boolean;
  description?: string | null;
}

export async function createModelAliasRecord(
  db: GatewayDatabase,
  input: CreateModelAliasInput,
): Promise<ModelAlias> {
  const [created] = await db
    .insert(modelAliases)
    .values({
      alias: input.alias.trim(),
      targets: input.targets,
      ttftTimeoutMs: input.ttftTimeoutMs ?? 5000,
      isActive: input.isActive ?? true,
      description: input.description ?? null,
    })
    .returning();

  if (!created) {
    throw new Error("Failed to insert model alias");
  }

  return created;
}

export interface UpdateModelAliasInput {
  targets?: AliasTarget[];
  ttftTimeoutMs?: number;
  isActive?: boolean;
  description?: string | null;
}

export async function updateModelAliasByIdentifier(
  db: GatewayDatabase,
  identifier: string,
  input: UpdateModelAliasInput,
): Promise<ModelAlias | null> {
  const trimmed = identifier.trim();
  if (!trimmed) {
    return null;
  }

  const patch: {
    targets?: AliasTarget[];
    ttftTimeoutMs?: number;
    isActive?: boolean;
    description?: string | null;
    updatedAt: Date;
  } = {
    updatedAt: new Date(),
  };

  if (input.targets !== undefined) {
    patch.targets = input.targets;
  }
  if (input.ttftTimeoutMs !== undefined) {
    patch.ttftTimeoutMs = input.ttftTimeoutMs;
  }
  if (input.isActive !== undefined) {
    patch.isActive = input.isActive;
  }
  if (input.description !== undefined) {
    patch.description = input.description;
  }

  const condition = isUuid(trimmed)
    ? eq(modelAliases.id, trimmed)
    : eq(modelAliases.alias, trimmed);

  const [updated] = await db
    .update(modelAliases)
    .set(patch)
    .where(condition)
    .returning();

  return updated ?? null;
}

export async function deleteModelAliasByIdentifier(
  db: GatewayDatabase,
  identifier: string,
): Promise<ModelAlias | null> {
  const trimmed = identifier.trim();
  if (!trimmed) {
    return null;
  }

  const condition = isUuid(trimmed)
    ? eq(modelAliases.id, trimmed)
    : eq(modelAliases.alias, trimmed);

  const [deleted] = await db
    .delete(modelAliases)
    .where(condition)
    .returning();

  return deleted ?? null;
}

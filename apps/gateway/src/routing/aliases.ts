import { and, eq } from "drizzle-orm";
import type { GatewayDatabase } from "../db.js";
import { modelAliases, type AliasTarget } from "../db/schema.js";

export interface ResolvedModelAlias {
  id: string;
  alias: string;
  target: AliasTarget;
  targets: AliasTarget[];
  ttftTimeoutMs: number;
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

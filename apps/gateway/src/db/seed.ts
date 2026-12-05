import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../config.js";
import { createDb, createPostgresPool, type GatewayDatabase } from "../db.js";
import { modelAliases, type AliasTarget } from "./schema.js";

export interface DefaultAliasDefinition {
  alias: string;
  targets: AliasTarget[];
  ttftTimeoutMs: number;
  description: string;
}

export const DEFAULT_MODEL_ALIASES: DefaultAliasDefinition[] = [
  {
    alias: "fast",
    targets: [{ provider: "mock", model: "mock-fast" }],
    ttftTimeoutMs: 5000,
    description: "Low-latency logical alias routed to default fast upstream model",
  },
  {
    alias: "smart",
    targets: [{ provider: "mock", model: "mock-smart" }],
    ttftTimeoutMs: 10000,
    description: "High-capability logical alias routed to default smart upstream model",
  },
];

export async function seedDefaultAliases(db: GatewayDatabase): Promise<void> {
  await db
    .insert(modelAliases)
    .values(
      DEFAULT_MODEL_ALIASES.map((item) => ({
        alias: item.alias,
        targets: item.targets,
        ttftTimeoutMs: item.ttftTimeoutMs,
        isActive: true,
        description: item.description,
      })),
    )
    .onConflictDoNothing({ target: modelAliases.alias });
}

const __filename = fileURLToPath(import.meta.url);

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  const config = loadConfig();
  const pool = createPostgresPool(config.databaseUrl);
  const db = createDb(pool);

  seedDefaultAliases(db)
    .then(() => {
      console.log("[gateway:db] default model aliases seeded");
    })
    .catch((err) => {
      console.error("[gateway:db] seeding failed:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await pool.end();
    });
}

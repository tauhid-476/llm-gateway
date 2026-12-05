import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { loadConfig } from "../config.js";
import { createDb, createPostgresPool, type GatewayDatabase } from "../db.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const MIGRATIONS_FOLDER = resolve(__dirname, "../../drizzle");

export async function runMigrations(db: GatewayDatabase): Promise<void> {
  await migrate(db, { migrationsFolder: MIGRATIONS_FOLDER });
}

if (process.argv[1] && resolve(process.argv[1]) === __filename) {
  const config = loadConfig();
  const pool = createPostgresPool(config.databaseUrl);
  const db = createDb(pool);

  runMigrations(db)
    .then(() => {
      console.log("[gateway:db] migrations applied");
    })
    .catch((err) => {
      console.error("[gateway:db] migration failed:", err);
      process.exitCode = 1;
    })
    .finally(async () => {
      await pool.end();
    });
}

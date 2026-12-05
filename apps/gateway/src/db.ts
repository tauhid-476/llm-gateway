import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./db/schema.js";

export type GatewayDatabase = NodePgDatabase<typeof schema>;

export function createPostgresPool(databaseUrl: string): Pool {
  const pool = new Pool({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 1500,
    idleTimeoutMillis: 30000,
    max: 10,
  });

  pool.on("error", (err) => {
    console.error("[gateway:postgres] idle client error:", err.message);
  });

  return pool;
}

export function createDb(pool: Pool): GatewayDatabase {
  return drizzle(pool, { schema });
}

export * from "./db/schema.js";

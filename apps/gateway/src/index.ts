import { serve } from "@hono/node-server";
import { createGatewayApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createDb, createPostgresPool } from "./db.js";
import { runMigrations } from "./db/migrate.js";
import { seedDefaultAliases } from "./db/seed.js";
import { createPostgresRequestLogger } from "./logging/index.js";
import { createRedisClient } from "./redis.js";

const config = loadConfig();
const postgres = createPostgresPool(config.databaseUrl);
const db = createDb(postgres);
const redis = createRedisClient(config.redisUrl);

await runMigrations(db);
await seedDefaultAliases(db);

const requestLogger = createPostgresRequestLogger({
  db,
  batchSize: config.requestLogBatchSize,
  flushIntervalMs: config.requestLogFlushIntervalMs,
  maxBufferSize: config.requestLogMaxBufferSize,
});

const app = createGatewayApp({
  config,
  postgres,
  redis,
  db,
  requestLogger,
});

const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
  },
  (info) => {
    console.log(`[gateway] listening on http://0.0.0.0:${info.port}`);
  },
);

let shuttingDown = false;
const shutdown = async (signal: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[gateway] received ${signal}, shutting down...`);

  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    if ("closeIdleConnections" in server && typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
    }
  });

  await requestLogger.shutdown();

  await Promise.allSettled([
    postgres.end(),
    redis.quit().catch(() => redis.disconnect()),
  ]);

  process.exit(0);
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

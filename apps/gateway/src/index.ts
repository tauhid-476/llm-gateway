import { serve } from "@hono/node-server";
import { createGatewayApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPostgresPool } from "./db.js";
import { createRedisClient } from "./redis.js";

const config = loadConfig();
const postgres = createPostgresPool(config.databaseUrl);
const redis = createRedisClient(config.redisUrl);

const app = createGatewayApp({
  config,
  postgres,
  redis,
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

  await Promise.allSettled([
    new Promise<void>((resolve) => {
      server.close(() => resolve());
    }),
    postgres.end(),
    redis.quit().catch(() => redis.disconnect()),
  ]);

  process.exit(0);
};

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

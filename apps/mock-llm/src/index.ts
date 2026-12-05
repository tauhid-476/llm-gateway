import { serve } from "@hono/node-server";
import { createMockLlmApp } from "./app.js";
import { loadConfig } from "./config.js";

const config = loadConfig();
const app = createMockLlmApp();

const server = serve(
  {
    fetch: app.fetch,
    port: config.port,
  },
  (info) => {
    console.log(`[mock-llm] listening on http://0.0.0.0:${info.port}`);
  },
);

const shutdown = (signal: string) => {
  console.log(`[mock-llm] received ${signal}, shutting down...`);
  server.close(() => {
    process.exit(0);
  });
};

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

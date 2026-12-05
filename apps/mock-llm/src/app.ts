import { Hono } from "hono";
import { handleChatCompletions } from "./routes/chat.js";

export function createMockLlmApp(): Hono {
  const app = new Hono();

  app.get("/health", (c) => {
    return c.json({
      status: "ok",
      service: "mock-llm",
    });
  });

  app.post("/v1/chat/completions", handleChatCompletions);
  app.post("/chat/completions", handleChatCompletions);

  return app;
}

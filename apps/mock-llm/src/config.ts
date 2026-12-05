export interface MockLlmConfig {
  port: number;
  defaultModel: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): MockLlmConfig {
  const rawPort = env.PORT ?? env.MOCK_LLM_PORT ?? "4000";
  const port = Number.parseInt(rawPort, 10);

  return {
    port: Number.isFinite(port) && port > 0 ? port : 4000,
    defaultModel: env.MOCK_DEFAULT_MODEL ?? "mock-gpt-4o-mini",
  };
}

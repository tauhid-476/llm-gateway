export interface GatewayConfig {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  mockLlmBaseUrl: string;
  upstreamTimeoutMs: number;
  healthCheckTimeoutMs: number;
  openaiApiKey?: string;
  geminiApiKey?: string;
}

function optionalSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const port = Number.parseInt(env.PORT ?? "8080", 10);
  const upstreamTimeoutMs = Number.parseInt(env.UPSTREAM_TIMEOUT_MS ?? "30000", 10);
  const healthCheckTimeoutMs = Number.parseInt(env.HEALTH_CHECK_TIMEOUT_MS ?? "1500", 10);

  return {
    port: Number.isFinite(port) && port > 0 ? port : 8080,
    databaseUrl:
      env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5435/llm_gateway",
    redisUrl: env.REDIS_URL ?? "redis://localhost:6380",
    mockLlmBaseUrl: (env.MOCK_LLM_BASE_URL ?? "http://localhost:4000").replace(/\/+$/, ""),
    upstreamTimeoutMs:
      Number.isFinite(upstreamTimeoutMs) && upstreamTimeoutMs > 0 ? upstreamTimeoutMs : 30000,
    healthCheckTimeoutMs:
      Number.isFinite(healthCheckTimeoutMs) && healthCheckTimeoutMs > 0
        ? healthCheckTimeoutMs
        : 1500,
    openaiApiKey: optionalSecret(env.OPENAI_API_KEY),
    geminiApiKey: optionalSecret(env.GEMINI_API_KEY),
  };
}

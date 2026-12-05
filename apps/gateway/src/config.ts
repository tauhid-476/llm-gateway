export interface GatewayConfig {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  mockLlmBaseUrl: string;
  openaiBaseUrl: string;
  geminiBaseUrl: string;
  upstreamTimeoutMs: number;
  healthCheckTimeoutMs: number;
  openaiApiKey?: string;
  geminiApiKey?: string;
}

function optionalSecret(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function normalizeBaseUrl(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim();
  const resolved = trimmed && trimmed.length > 0 ? trimmed : fallback;
  return resolved.replace(/\/+$/, "");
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
    mockLlmBaseUrl: normalizeBaseUrl(env.MOCK_LLM_BASE_URL, "http://localhost:4000"),
    openaiBaseUrl: normalizeBaseUrl(env.OPENAI_BASE_URL, "https://api.openai.com/v1"),
    geminiBaseUrl: normalizeBaseUrl(
      env.GEMINI_BASE_URL,
      "https://generativelanguage.googleapis.com/v1beta",
    ),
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

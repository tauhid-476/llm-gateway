export interface GatewayConfig {
  port: number;
  databaseUrl: string;
  redisUrl: string;
  mockLlmBaseUrl: string;
  openaiBaseUrl: string;
  geminiBaseUrl: string;
  upstreamTimeoutMs: number;
  healthCheckTimeoutMs: number;
  defaultMaxTokens: number;
  rateLimitWindowSeconds: number;
  promptCacheTtlSeconds: number;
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

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? String(fallback), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseNonNegativeInt(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return fallback;
  }
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  return {
    port: parsePositiveInt(env.PORT, 8080),
    databaseUrl:
      env.DATABASE_URL ?? "postgres://gateway:gateway@localhost:5435/llm_gateway",
    redisUrl: env.REDIS_URL ?? "redis://localhost:6380",
    mockLlmBaseUrl: normalizeBaseUrl(env.MOCK_LLM_BASE_URL, "http://localhost:4000"),
    openaiBaseUrl: normalizeBaseUrl(env.OPENAI_BASE_URL, "https://api.openai.com/v1"),
    geminiBaseUrl: normalizeBaseUrl(
      env.GEMINI_BASE_URL,
      "https://generativelanguage.googleapis.com/v1beta",
    ),
    upstreamTimeoutMs: parsePositiveInt(env.UPSTREAM_TIMEOUT_MS, 30000),
    healthCheckTimeoutMs: parsePositiveInt(env.HEALTH_CHECK_TIMEOUT_MS, 1500),
    defaultMaxTokens: parsePositiveInt(env.DEFAULT_MAX_TOKENS, 1024),
    rateLimitWindowSeconds: parsePositiveInt(env.RATE_LIMIT_WINDOW_SECONDS, 60),
    promptCacheTtlSeconds: parseNonNegativeInt(env.PROMPT_CACHE_TTL_SECONDS, 3600),
    openaiApiKey: optionalSecret(env.OPENAI_API_KEY),
    geminiApiKey: optionalSecret(env.GEMINI_API_KEY),
  };
}

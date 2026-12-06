export interface GatewayConfig {
  port: number;
  adminApiKey?: string;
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
  circuitBreakerWindowMs: number;
  circuitBreakerMinimumRequests: number;
  circuitBreakerFailureRateThreshold: number;
  circuitBreakerConsecutiveFailureThreshold: number;
  circuitBreakerCooldownMs: number;
  circuitBreakerHalfOpenMaxProbes: number;
  circuitBreakerHalfOpenSuccessThreshold: number;
  requestLogBatchSize: number;
  requestLogFlushIntervalMs: number;
  requestLogMaxBufferSize: number;
  otelServiceName: string;
  otelExporterOtlpEndpoint?: string;
  otelTracesEnabled: boolean;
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

function parseUnitInterval(value: string | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  const parsed = Number.parseFloat(value.trim());
  return Number.isFinite(parsed) && parsed > 0 && parsed <= 1 ? parsed : fallback;
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") {
    return true;
  }
  if (normalized === "false" || normalized === "0" || normalized === "no") {
    return false;
  }
  return fallback;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const otelExporterOtlpEndpoint = optionalSecret(
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT ?? env.OTEL_EXPORTER_OTLP_ENDPOINT,
  );

  return {
    port: parsePositiveInt(env.PORT, 8080),
    adminApiKey: optionalSecret(env.ADMIN_API_KEY),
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
    circuitBreakerWindowMs: parsePositiveInt(env.CIRCUIT_BREAKER_WINDOW_MS, 60000),
    circuitBreakerMinimumRequests: parsePositiveInt(env.CIRCUIT_BREAKER_MINIMUM_REQUESTS, 5),
    circuitBreakerFailureRateThreshold: parseUnitInterval(
      env.CIRCUIT_BREAKER_FAILURE_RATE_THRESHOLD,
      0.5,
    ),
    circuitBreakerConsecutiveFailureThreshold: parsePositiveInt(
      env.CIRCUIT_BREAKER_CONSECUTIVE_FAILURE_THRESHOLD,
      5,
    ),
    circuitBreakerCooldownMs: parsePositiveInt(env.CIRCUIT_BREAKER_COOLDOWN_MS, 30000),
    circuitBreakerHalfOpenMaxProbes: parsePositiveInt(
      env.CIRCUIT_BREAKER_HALF_OPEN_MAX_PROBES,
      1,
    ),
    circuitBreakerHalfOpenSuccessThreshold: parsePositiveInt(
      env.CIRCUIT_BREAKER_HALF_OPEN_SUCCESS_THRESHOLD,
      1,
    ),
    requestLogBatchSize: parsePositiveInt(env.REQUEST_LOG_BATCH_SIZE, 50),
    requestLogFlushIntervalMs: parsePositiveInt(env.REQUEST_LOG_FLUSH_INTERVAL_MS, 100),
    requestLogMaxBufferSize: parsePositiveInt(env.REQUEST_LOG_MAX_BUFFER_SIZE, 10000),
    otelServiceName: optionalSecret(env.OTEL_SERVICE_NAME) ?? "llm-gateway",
    otelExporterOtlpEndpoint,
    otelTracesEnabled: parseBoolean(env.OTEL_TRACES_ENABLED, true),
    openaiApiKey: optionalSecret(env.OPENAI_API_KEY),
    geminiApiKey: optionalSecret(env.GEMINI_API_KEY),
  };
}

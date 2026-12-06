import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";
import type { CircuitBreakerSnapshot, CircuitState, CircuitStateChangeEvent } from "../resilience/index.js";

export interface GatewayMetricsOptions {
  registry?: Registry;
  includeDefaultMetrics?: boolean;
  initialProviders?: string[];
}

export interface RecordRequestMetricInput {
  route: string;
  method: string;
  statusCode: number;
  provider?: string | null;
  modelAlias?: string | null;
  cacheHit: boolean;
  stream: boolean;
  durationSeconds: number;
}

export interface RecordTtftMetricInput {
  provider: string;
  modelAlias: string;
  ttftSeconds: number;
}

export interface RecordTokensAndSpendInput {
  provider: string;
  modelAlias: string;
  inputTokens: number;
  outputTokens: number;
  usdSpend: number;
}

export interface RecordProviderAttemptInput {
  provider: string;
  modelAlias: string;
  outcome: "success" | "error" | "circuit_open" | "client_abort";
  errorReason?: string;
  statusCode?: number;
}

export interface RecordFallbackInput {
  fromProvider: string;
  toProvider: string;
  modelAlias: string;
  reason: string;
}

export interface RecordCacheLookupInput {
  modelAlias: string;
  result: "hit" | "miss" | "bypass";
}

export function circuitStateToMetricValue(state: CircuitState): number {
  switch (state) {
    case "closed":
      return 0;
    case "half_open":
      return 1;
    case "open":
      return 2;
  }
}

export interface GatewayMetrics {
  readonly registry: Registry;
  recordRequest(input: RecordRequestMetricInput): void;
  recordTtft(input: RecordTtftMetricInput): void;
  recordTokensAndSpend(input: RecordTokensAndSpendInput): void;
  recordProviderAttempt(input: RecordProviderAttemptInput): void;
  recordFallback(input: RecordFallbackInput): void;
  recordCacheLookup(input: RecordCacheLookupInput): void;
  recordCircuitStateChange(event: CircuitStateChangeEvent): void;
  syncCircuitBreakerSnapshots(snapshots: CircuitBreakerSnapshot[]): void;
  renderMetrics(): Promise<{ contentType: string; body: string }>;
}

export function createGatewayMetrics(options: GatewayMetricsOptions = {}): GatewayMetrics {
  const registry = options.registry ?? new Registry();

  if (options.includeDefaultMetrics ?? true) {
    collectDefaultMetrics({ register: registry });
  }

  const requestsTotal = new Counter({
    name: "llm_gateway_requests_total",
    help: "Total HTTP requests processed by the LLM gateway",
    labelNames: [
      "route",
      "method",
      "status_code",
      "provider",
      "model_alias",
      "cache_hit",
      "stream",
    ] as const,
    registers: [registry],
  });

  const requestDurationSeconds = new Histogram({
    name: "llm_gateway_request_duration_seconds",
    help: "End-to-end gateway request latency in seconds",
    labelNames: [
      "route",
      "method",
      "status_code",
      "provider",
      "model_alias",
      "cache_hit",
      "stream",
    ] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 30, 60],
    registers: [registry],
  });

  const ttftSeconds = new Histogram({
    name: "llm_gateway_ttft_seconds",
    help: "Time to first token (TTFT) for streaming upstream responses in seconds",
    labelNames: ["provider", "model_alias"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
    registers: [registry],
  });

  const tokensTotal = new Counter({
    name: "llm_gateway_tokens_total",
    help: "Total LLM tokens processed by direction, provider, and model alias",
    labelNames: ["direction", "provider", "model_alias"] as const,
    registers: [registry],
  });

  const usdSpendTotal = new Counter({
    name: "llm_gateway_usd_spend_total",
    help: "Cumulative estimated/reconciled LLM spend in USD",
    labelNames: ["provider", "model_alias"] as const,
    registers: [registry],
  });

  const providerRequestsTotal = new Counter({
    name: "llm_gateway_provider_requests_total",
    help: "Total upstream provider attempt outcomes",
    labelNames: ["provider", "model_alias", "outcome"] as const,
    registers: [registry],
  });

  const providerErrorsTotal = new Counter({
    name: "llm_gateway_provider_errors_total",
    help: "Total upstream provider errors by provider, reason, and HTTP status code",
    labelNames: ["provider", "reason", "status_code"] as const,
    registers: [registry],
  });

  const fallbacksTotal = new Counter({
    name: "llm_gateway_fallbacks_total",
    help: "Total provider failover hops executed",
    labelNames: ["from_provider", "to_provider", "model_alias", "reason"] as const,
    registers: [registry],
  });

  const circuitBreakerState = new Gauge({
    name: "llm_gateway_circuit_breaker_state",
    help: "Circuit breaker state per provider (0=closed, 1=half_open, 2=open)",
    labelNames: ["provider"] as const,
    registers: [registry],
  });

  const circuitBreakerTransitionsTotal = new Counter({
    name: "llm_gateway_circuit_breaker_transitions_total",
    help: "Total circuit breaker state transitions per provider",
    labelNames: ["provider", "from", "to", "reason"] as const,
    registers: [registry],
  });

  const cacheRequestsTotal = new Counter({
    name: "llm_gateway_cache_requests_total",
    help: "Total prompt cache lookups by result (hit, miss, bypass) and model alias",
    labelNames: ["result", "model_alias"] as const,
    registers: [registry],
  });

  const cacheHitRatio = new Gauge({
    name: "llm_gateway_cache_hit_ratio",
    help: "Cumulative prompt cache hit ratio (hits / (hits + misses))",
    registers: [registry],
  });

  let cacheHits = 0;
  let cacheMisses = 0;
  cacheHitRatio.set(0);

  for (const provider of options.initialProviders ?? []) {
    circuitBreakerState.set({ provider }, 0);
  }

  return {
    registry,

    recordRequest(input) {
      const labels = {
        route: input.route,
        method: input.method.toUpperCase(),
        status_code: String(input.statusCode),
        provider: input.provider ?? "none",
        model_alias: input.modelAlias ?? "unknown",
        cache_hit: input.cacheHit ? "true" : "false",
        stream: input.stream ? "true" : "false",
      };
      requestsTotal.inc(labels, 1);
      requestDurationSeconds.observe(labels, Math.max(0, input.durationSeconds));
    },

    recordTtft(input) {
      if (!Number.isFinite(input.ttftSeconds) || input.ttftSeconds < 0) {
        return;
      }
      ttftSeconds.observe(
        {
          provider: input.provider,
          model_alias: input.modelAlias,
        },
        input.ttftSeconds,
      );
    },

    recordTokensAndSpend(input) {
      if (input.inputTokens > 0) {
        tokensTotal.inc(
          {
            direction: "input",
            provider: input.provider,
            model_alias: input.modelAlias,
          },
          input.inputTokens,
        );
      }
      if (input.outputTokens > 0) {
        tokensTotal.inc(
          {
            direction: "output",
            provider: input.provider,
            model_alias: input.modelAlias,
          },
          input.outputTokens,
        );
      }
      if (input.usdSpend > 0) {
        usdSpendTotal.inc(
          {
            provider: input.provider,
            model_alias: input.modelAlias,
          },
          input.usdSpend,
        );
      }
    },

    recordProviderAttempt(input) {
      providerRequestsTotal.inc(
        {
          provider: input.provider,
          model_alias: input.modelAlias,
          outcome: input.outcome,
        },
        1,
      );

      if (input.outcome === "error" || input.outcome === "circuit_open") {
        providerErrorsTotal.inc(
          {
            provider: input.provider,
            reason: input.errorReason ?? input.outcome,
            status_code: String(input.statusCode ?? 503),
          },
          1,
        );
      }
    },

    recordFallback(input) {
      fallbacksTotal.inc(
        {
          from_provider: input.fromProvider,
          to_provider: input.toProvider,
          model_alias: input.modelAlias,
          reason: input.reason,
        },
        1,
      );
    },

    recordCacheLookup(input) {
      cacheRequestsTotal.inc(
        {
          result: input.result,
          model_alias: input.modelAlias,
        },
        1,
      );
      if (input.result === "hit") {
        cacheHits += 1;
      } else if (input.result === "miss") {
        cacheMisses += 1;
      }
      const totalEligible = cacheHits + cacheMisses;
      cacheHitRatio.set(totalEligible > 0 ? cacheHits / totalEligible : 0);
    },

    recordCircuitStateChange(event) {
      circuitBreakerState.set({ provider: event.provider }, circuitStateToMetricValue(event.to));
      circuitBreakerTransitionsTotal.inc(
        {
          provider: event.provider,
          from: event.from,
          to: event.to,
          reason: event.reason,
        },
        1,
      );
    },

    syncCircuitBreakerSnapshots(snapshots) {
      for (const snapshot of snapshots) {
        circuitBreakerState.set(
          { provider: snapshot.provider },
          circuitStateToMetricValue(snapshot.state),
        );
      }
    },

    async renderMetrics() {
      const body = await registry.metrics();
      return {
        contentType: registry.contentType,
        body,
      };
    },
  };
}

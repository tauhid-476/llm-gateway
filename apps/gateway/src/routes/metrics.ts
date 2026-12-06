import type { Context } from "hono";
import type { GatewayMetrics } from "../observability/metrics.js";
import type { CircuitBreakerRegistry } from "../resilience/index.js";

export interface MetricsHandlerOptions {
  metrics: GatewayMetrics;
  circuitBreakers?: CircuitBreakerRegistry;
}

export function createMetricsHandler(options: MetricsHandlerOptions) {
  return async (c: Context) => {
    if (options.circuitBreakers) {
      options.metrics.syncCircuitBreakerSnapshots(
        Object.values(options.circuitBreakers.listSnapshots()),
      );
    }

    const { contentType, body } = await options.metrics.renderMetrics();
    return c.newResponse(body, 200, {
      "Content-Type": contentType,
      "Cache-Control": "no-store",
    });
  };
}

import type { SpanExporter } from "@opentelemetry/sdk-trace";
import type { Registry } from "prom-client";
import { createGatewayMetrics, type GatewayMetrics } from "./metrics.js";
import { createGatewayTracing, type GatewayTracing } from "./tracing.js";

export * from "./metrics.js";
export * from "./tracing.js";

export interface GatewayTelemetryOptions {
  serviceName?: string;
  serviceVersion?: string;
  otlpEndpoint?: string;
  spanExporter?: SpanExporter;
  useSimpleSpanProcessor?: boolean;
  scheduledDelayMillis?: number;
  registerGlobalTracer?: boolean;
  tracingEnabled?: boolean;
  metricsRegistry?: Registry;
  includeDefaultMetrics?: boolean;
  initialProviders?: string[];
}

export interface GatewayTelemetry {
  readonly tracing: GatewayTracing;
  readonly metrics: GatewayMetrics;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

export function createGatewayTelemetry(options: GatewayTelemetryOptions = {}): GatewayTelemetry {
  const tracing = createGatewayTracing({
    serviceName: options.serviceName,
    serviceVersion: options.serviceVersion,
    otlpEndpoint: options.otlpEndpoint,
    spanExporter: options.spanExporter,
    useSimpleSpanProcessor: options.useSimpleSpanProcessor,
    scheduledDelayMillis: options.scheduledDelayMillis,
    registerGlobal: options.registerGlobalTracer,
    enabled: options.tracingEnabled,
  });

  const metrics = createGatewayMetrics({
    registry: options.metricsRegistry,
    includeDefaultMetrics: options.includeDefaultMetrics,
    initialProviders: options.initialProviders,
  });

  return {
    tracing,
    metrics,
    async forceFlush() {
      await tracing.forceFlush();
    },
    async shutdown() {
      await tracing.shutdown();
    },
  };
}

import { InMemorySpanExporter } from "@opentelemetry/sdk-trace";
import { SpanStatusCode } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import {
  circuitStateToMetricValue,
  createGatewayMetrics,
  createGatewayTelemetry,
  manageSpan,
  normalizeOtlpTraceUrl,
} from "../../apps/gateway/src/observability/index.js";

describe("Observability unit helpers", () => {
  it("normalizes OTLP endpoint URLs to /v1/traces", () => {
    expect(normalizeOtlpTraceUrl("http://jaeger:4318")).toBe("http://jaeger:4318/v1/traces");
    expect(normalizeOtlpTraceUrl("http://jaeger:4318/")).toBe("http://jaeger:4318/v1/traces");
    expect(normalizeOtlpTraceUrl("http://jaeger:4318/v1/traces")).toBe(
      "http://jaeger:4318/v1/traces",
    );
  });

  it("maps circuit breaker states to numeric Prometheus gauge values", () => {
    expect(circuitStateToMetricValue("closed")).toBe(0);
    expect(circuitStateToMetricValue("half_open")).toBe(1);
    expect(circuitStateToMetricValue("open")).toBe(2);
  });

  it("prevents double-ending spans via manageSpan", async () => {
    const exporter = new InMemorySpanExporter();
    const telemetry = createGatewayTelemetry({
      spanExporter: exporter,
      useSimpleSpanProcessor: true,
      includeDefaultMetrics: false,
    });

    const span = telemetry.tracing.tracer.startSpan("test.span");
    const managed = manageSpan(span);
    managed.endOnce({ code: SpanStatusCode.OK }, { "test.attr": "first" });
    managed.endOnce({ code: SpanStatusCode.ERROR, message: "late" }, { "test.attr": "second" });

    await telemetry.forceFlush();
    const spans = exporter.getFinishedSpans();
    expect(spans).toHaveLength(1);
    expect(spans[0]?.attributes["test.attr"]).toBe("first");
    expect(spans[0]?.status.code).toBe(SpanStatusCode.OK);
    await telemetry.shutdown();
  });

  it("tracks cache hit ratio and Prometheus text format", async () => {
    const metrics = createGatewayMetrics({
      includeDefaultMetrics: false,
      initialProviders: ["mock", "openai"],
    });

    metrics.recordCacheLookup({ modelAlias: "fast", result: "miss" });
    metrics.recordCacheLookup({ modelAlias: "fast", result: "hit" });
    metrics.recordCacheLookup({ modelAlias: "fast", result: "bypass" });
    metrics.recordTtft({ provider: "mock", modelAlias: "fast", ttftSeconds: 0.042 });
    metrics.recordTokensAndSpend({
      provider: "mock",
      modelAlias: "fast",
      inputTokens: 12,
      outputTokens: 20,
      usdSpend: 0.000052,
    });

    const { contentType, body } = await metrics.renderMetrics();
    expect(contentType).toContain("text/plain");
    expect(body).toContain("llm_gateway_cache_hit_ratio 0.5");
    expect(body).toContain('llm_gateway_circuit_breaker_state{provider="mock"} 0');
    expect(body).toContain('llm_gateway_ttft_seconds_count{provider="mock",model_alias="fast"} 1');
    expect(body).toContain(
      'llm_gateway_tokens_total{direction="input",provider="mock",model_alias="fast"} 12',
    );
    expect(body).toContain(
      'llm_gateway_tokens_total{direction="output",provider="mock",model_alias="fast"} 20',
    );
  });
});

import {
  context,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { defaultResource, resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace";
import {
  ATTR_SERVICE_NAME,
  ATTR_SERVICE_VERSION,
} from "@opentelemetry/semantic-conventions";

let contextManagerRegistered = false;

export function ensureAsyncContextManager(): void {
  if (contextManagerRegistered) {
    return;
  }
  contextManagerRegistered = true;
  const manager = new AsyncLocalStorageContextManager();
  manager.enable();
  context.setGlobalContextManager(manager);
}

export function normalizeOtlpTraceUrl(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/v1/traces")) {
    return trimmed;
  }
  return `${trimmed}/v1/traces`;
}

export interface GatewayTracingOptions {
  serviceName?: string;
  serviceVersion?: string;
  otlpEndpoint?: string;
  spanExporter?: SpanExporter;
  useSimpleSpanProcessor?: boolean;
  scheduledDelayMillis?: number;
  registerGlobal?: boolean;
  enabled?: boolean;
}

export interface GatewayTracing {
  readonly enabled: boolean;
  readonly tracer: Tracer;
  readonly provider: TracerProvider | null;
  readonly propagator: W3CTraceContextPropagator;
  extractParentContext(headers: Headers): Context;
  injectHeaders(ctx: Context, target: Headers): void;
  forceFlush(): Promise<void>;
  shutdown(): Promise<void>;
}

const HEADER_GETTER = {
  keys(carrier: Headers): string[] {
    return Array.from(carrier.keys());
  },
  get(carrier: Headers, key: string): string | undefined {
    return carrier.get(key) ?? undefined;
  },
};

const HEADER_SETTER = {
  set(carrier: Headers, key: string, value: string): void {
    carrier.set(key, value);
  },
};

export function createGatewayTracing(options: GatewayTracingOptions = {}): GatewayTracing {
  ensureAsyncContextManager();

  const enabled = options.enabled ?? true;
  const serviceName = options.serviceName ?? "llm-gateway";
  const serviceVersion = options.serviceVersion ?? "0.1.0";
  const propagator = new W3CTraceContextPropagator();

  if (!enabled) {
    const noopTracer = trace.getTracer(serviceName, serviceVersion);
    return {
      enabled: false,
      tracer: noopTracer,
      provider: null,
      propagator,
      extractParentContext: (headers) => propagator.extract(context.active(), headers, HEADER_GETTER),
      injectHeaders: (ctx, target) => {
        propagator.inject(ctx, target, HEADER_SETTER);
      },
      forceFlush: async () => {},
      shutdown: async () => {},
    };
  }

  let exporter = options.spanExporter;
  let isOtlpExporter = false;
  if (!exporter && options.otlpEndpoint && options.otlpEndpoint.trim().length > 0) {
    exporter = new OTLPTraceExporter({
      url: normalizeOtlpTraceUrl(options.otlpEndpoint),
    });
    isOtlpExporter = true;
  }

  const spanProcessors: SpanProcessor[] = [];
  if (exporter) {
    if (options.useSimpleSpanProcessor || !isOtlpExporter) {
      spanProcessors.push(new SimpleSpanProcessor({ exporter }));
    } else {
      spanProcessors.push(
        new BatchSpanProcessor({
          exporter,
          scheduledDelayMillis: options.scheduledDelayMillis ?? 1000,
        }),
      );
    }
  }

  const resource = defaultResource().merge(
    resourceFromAttributes({
      [ATTR_SERVICE_NAME]: serviceName,
      [ATTR_SERVICE_VERSION]: serviceVersion,
    }),
  );

  const provider = new TracerProvider({
    resource,
    spanProcessors,
  });

  if (options.registerGlobal) {
    trace.setGlobalTracerProvider(provider);
  }

  const tracer = provider.getTracer(serviceName, serviceVersion);

  return {
    enabled: true,
    tracer,
    provider,
    propagator,
    extractParentContext: (headers) => propagator.extract(context.active(), headers, HEADER_GETTER),
    injectHeaders: (ctx, target) => {
      propagator.inject(ctx, target, HEADER_SETTER);
    },
    forceFlush: async () => {
      await provider.forceFlush();
    },
    shutdown: async () => {
      await provider.shutdown();
    },
  };
}

export interface ManagedSpan {
  readonly span: Span;
  readonly ended: boolean;
  setAttributes(attributes: Attributes): void;
  recordError(error: unknown, message?: string): void;
  endOnce(status?: { code: SpanStatusCode; message?: string }, attributes?: Attributes): void;
}

export function manageSpan(span: Span): ManagedSpan {
  let ended = false;
  return {
    span,
    get ended() {
      return ended;
    },
    setAttributes(attributes: Attributes) {
      if (!ended) {
        span.setAttributes(attributes);
      }
    },
    recordError(error: unknown, message?: string) {
      if (ended) {
        return;
      }
      if (error instanceof Error) {
        span.recordException(error);
      }
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: message ?? (error instanceof Error ? error.message : String(error)),
      });
    },
    endOnce(status?: { code: SpanStatusCode; message?: string }, attributes?: Attributes) {
      if (ended) {
        return;
      }
      ended = true;
      if (attributes) {
        span.setAttributes(attributes);
      }
      if (status) {
        span.setStatus(status);
      }
      span.end();
    },
  };
}

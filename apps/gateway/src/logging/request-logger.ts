import type { GatewayDatabase } from "../db.js";
import { requestLogs, type NewRequestLog } from "../db/schema.js";

export interface RequestLogInput {
  virtualKeyId: string | null;
  modelAlias: string | null;
  resolvedProvider: string | null;
  resolvedModel?: string | null;
  inputTokens: number;
  outputTokens: number;
  estimatedCostNanodollars: number;
  ttftMs: number | null;
  totalLatencyMs: number;
  statusCode: number;
  cacheHit: boolean;
  fallbackCount: number;
  stream?: boolean;
  errorCode?: string | null;
  createdAt?: Date;
}

export interface RequestLogger {
  enqueue(entry: RequestLogInput): void;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
  pendingCount(): number;
}

export interface PostgresRequestLoggerOptions {
  db: GatewayDatabase;
  batchSize?: number;
  flushIntervalMs?: number;
  maxBufferSize?: number;
  insertRows?: (rows: NewRequestLog[]) => Promise<void>;
  onFlush?: (rows: NewRequestLog[]) => void | Promise<void>;
  onFlushError?: (error: unknown, rows: NewRequestLog[]) => void;
}

const DEFAULT_BATCH_SIZE = 50;
const DEFAULT_FLUSH_INTERVAL_MS = 100;
const DEFAULT_MAX_BUFFER_SIZE = 10_000;

export function nanodollarsToUsdNumericString(nanodollars: number): string {
  const safe = Math.max(0, Math.round(Number.isFinite(nanodollars) ? nanodollars : 0));
  const whole = Math.floor(safe / 1_000_000_000);
  const frac = String(safe % 1_000_000_000).padStart(9, "0");
  return `${whole}.${frac}`;
}

function toNewRequestLog(entry: RequestLogInput): NewRequestLog {
  return {
    virtualKeyId: entry.virtualKeyId ?? null,
    modelAlias: entry.modelAlias ?? null,
    resolvedProvider: entry.resolvedProvider ?? null,
    resolvedModel: entry.resolvedModel ?? null,
    inputTokens: Math.max(0, Math.round(Number.isFinite(entry.inputTokens) ? entry.inputTokens : 0)),
    outputTokens: Math.max(
      0,
      Math.round(Number.isFinite(entry.outputTokens) ? entry.outputTokens : 0),
    ),
    estimatedUsdCost: nanodollarsToUsdNumericString(entry.estimatedCostNanodollars),
    ttftMs: entry.ttftMs !== null && Number.isFinite(entry.ttftMs) ? Math.max(0, entry.ttftMs) : null,
    totalLatencyMs: Math.max(
      0,
      Number.isFinite(entry.totalLatencyMs) ? entry.totalLatencyMs : 0,
    ),
    statusCode: entry.statusCode,
    cacheHit: entry.cacheHit,
    fallbackCount: Math.max(
      0,
      Math.round(Number.isFinite(entry.fallbackCount) ? entry.fallbackCount : 0),
    ),
    stream: entry.stream ?? false,
    errorCode: entry.errorCode ?? null,
    createdAt: entry.createdAt ?? new Date(),
  };
}

export function createPostgresRequestLogger(
  options: PostgresRequestLoggerOptions,
): RequestLogger {
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? DEFAULT_BATCH_SIZE));
  const flushIntervalMs = Math.max(
    1,
    Math.floor(options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS),
  );
  const maxBufferSize = Math.max(
    batchSize,
    Math.floor(options.maxBufferSize ?? DEFAULT_MAX_BUFFER_SIZE),
  );

  const insertRows =
    options.insertRows ??
    (async (rows: NewRequestLog[]) => {
      await options.db.insert(requestLogs).values(rows);
    });

  const buffer: NewRequestLog[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let inFlightFlush: Promise<void> | null = null;
  let inFlightCount = 0;
  let closed = false;
  let droppedTotal = 0;

  const clearFlushTimer = () => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  const armFlushTimer = () => {
    if (flushTimer !== null || closed) {
      return;
    }
    flushTimer = setTimeout(() => {
      flushTimer = null;
      void flush();
    }, flushIntervalMs);
    flushTimer.unref?.();
  };

  const runFlushLoop = async (): Promise<void> => {
    while (buffer.length > 0) {
      const batch = buffer.splice(0, batchSize);
      inFlightCount += batch.length;
      try {
        await insertRows(batch);
        if (options.onFlush) {
          await options.onFlush(batch);
        }
      } catch (error) {
        if (options.onFlushError) {
          options.onFlushError(error, batch);
        } else {
          console.error("[gateway:logs] failed to flush request_logs batch:", error);
        }
      } finally {
        inFlightCount = Math.max(0, inFlightCount - batch.length);
      }
    }
  };

  const flush = async (): Promise<void> => {
    clearFlushTimer();

    if (inFlightFlush) {
      await inFlightFlush;
      if (buffer.length === 0) {
        return;
      }
    }

    while (buffer.length > 0) {
      const promise = runFlushLoop();
      inFlightFlush = promise;
      try {
        await promise;
      } finally {
        if (inFlightFlush === promise) {
          inFlightFlush = null;
        }
      }
    }
  };

  const enqueue = (entry: RequestLogInput): void => {
    const row = toNewRequestLog(entry);

    if (buffer.length >= maxBufferSize) {
      buffer.shift();
      droppedTotal += 1;
      if (droppedTotal === 1 || droppedTotal % 100 === 0) {
        console.error(
          `[gateway:logs] request_logs buffer full (${maxBufferSize}), dropped oldest entry (total dropped: ${droppedTotal})`,
        );
      }
    }

    buffer.push(row);

    if (buffer.length >= batchSize) {
      clearFlushTimer();
      void flush();
      return;
    }

    if (!closed) {
      armFlushTimer();
    }
  };

  const shutdown = async (): Promise<void> => {
    closed = true;
    clearFlushTimer();
    await flush();
  };

  return {
    enqueue,
    flush,
    shutdown,
    pendingCount: () => buffer.length + inFlightCount,
  };
}

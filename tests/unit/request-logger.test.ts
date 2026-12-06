import { describe, expect, it } from "vitest";
import type { GatewayDatabase } from "../../apps/gateway/src/db.js";
import type { NewRequestLog } from "../../apps/gateway/src/db/schema.js";
import {
  createPostgresRequestLogger,
  nanodollarsToUsdNumericString,
  type RequestLogInput,
} from "../../apps/gateway/src/logging/index.js";

function makeEntry(overrides: Partial<RequestLogInput> = {}): RequestLogInput {
  return {
    virtualKeyId: "00000000-0000-0000-0000-000000000001",
    modelAlias: "fast",
    resolvedProvider: "mock",
    resolvedModel: "mock-fast",
    inputTokens: 10,
    outputTokens: 20,
    estimatedCostNanodollars: 50_000,
    ttftMs: null,
    totalLatencyMs: 12.5,
    statusCode: 200,
    cacheHit: false,
    fallbackCount: 0,
    stream: false,
    errorCode: null,
    ...overrides,
  };
}

const dummyDb = {} as GatewayDatabase;

describe("createPostgresRequestLogger", () => {
  it("formats nanodollars to exact 9-decimal USD numeric strings", () => {
    expect(nanodollarsToUsdNumericString(0)).toBe("0.000000000");
    expect(nanodollarsToUsdNumericString(1)).toBe("0.000000001");
    expect(nanodollarsToUsdNumericString(50_000)).toBe("0.000050000");
    expect(nanodollarsToUsdNumericString(1_234_567_890)).toBe("1.234567890");
    expect(nanodollarsToUsdNumericString(-100)).toBe("0.000000000");
    expect(nanodollarsToUsdNumericString(Number.NaN)).toBe("0.000000000");
  });

  it("batches inserts immediately when batchSize is reached without blocking enqueue", async () => {
    const batches: NewRequestLog[][] = [];
    let resolveInsert!: () => void;
    const insertGate = new Promise<void>((resolve) => {
      resolveInsert = resolve;
    });

    const logger = createPostgresRequestLogger({
      db: dummyDb,
      batchSize: 3,
      flushIntervalMs: 60_000,
      insertRows: async (rows) => {
        batches.push(rows);
        await insertGate;
      },
    });

    const start = performance.now();
    logger.enqueue(makeEntry({ statusCode: 200 }));
    logger.enqueue(makeEntry({ statusCode: 201 }));
    expect(batches).toHaveLength(0);
    expect(logger.pendingCount()).toBe(2);

    logger.enqueue(makeEntry({ statusCode: 202 }));
    const elapsedMs = performance.now() - start;

    // enqueue remains synchronous even while insertRows is blocked.
    expect(elapsedMs).toBeLessThan(20);
    await Promise.resolve();
    expect(batches).toHaveLength(1);
    expect(batches[0]).toHaveLength(3);

    // Enqueue a 4th item while the first batch is still in flight, then shutdown.
    logger.enqueue(makeEntry({ statusCode: 429 }));
    const shutdownPromise = logger.shutdown();
    resolveInsert();
    await shutdownPromise;

    expect(batches).toHaveLength(2);
    expect(batches[1]).toHaveLength(1);
    expect(batches[1]?.[0]?.statusCode).toBe(429);
    expect(logger.pendingCount()).toBe(0);
  });

  it("flushes buffered rows on timer interval", async () => {
    const inserted: NewRequestLog[] = [];
    const logger = createPostgresRequestLogger({
      db: dummyDb,
      batchSize: 100,
      flushIntervalMs: 25,
      insertRows: async (rows) => {
        inserted.push(...rows);
      },
    });

    logger.enqueue(makeEntry({ modelAlias: "smart" }));
    expect(inserted).toHaveLength(0);

    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.modelAlias).toBe("smart");

    await logger.shutdown();
  });

  it("caps buffer at maxBufferSize and survives transient insert failures", async () => {
    const inserted: NewRequestLog[] = [];
    const errors: unknown[] = [];
    let callCount = 0;
    let releaseFirstBatch!: () => void;
    const firstBatchGate = new Promise<void>((resolve) => {
      releaseFirstBatch = resolve;
    });

    const logger = createPostgresRequestLogger({
      db: dummyDb,
      batchSize: 3,
      flushIntervalMs: 60_000,
      maxBufferSize: 4,
      insertRows: async (rows) => {
        callCount += 1;
        if (callCount === 1) {
          await firstBatchGate;
          throw new Error("temporary db outage");
        }
        inserted.push(...rows);
      },
      onFlushError: (err) => {
        errors.push(err);
      },
    });

    // First 3 items trigger batch 1, which blocks on firstBatchGate.
    logger.enqueue(makeEntry({ inputTokens: 0 }));
    logger.enqueue(makeEntry({ inputTokens: 1 }));
    logger.enqueue(makeEntry({ inputTokens: 2 }));

    // While batch 1 is in flight, push 6 more items into a buffer capped at maxBufferSize=4.
    // Oldest 2 (3 and 4) are dropped, leaving [5, 6, 7, 8].
    for (let i = 3; i <= 8; i += 1) {
      logger.enqueue(makeEntry({ inputTokens: i }));
    }

    releaseFirstBatch();
    await logger.shutdown();

    expect(errors).toHaveLength(1);
    expect(inserted.map((r) => r.inputTokens)).toEqual([5, 6, 7, 8]);
  });
});

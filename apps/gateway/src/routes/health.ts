import type { Context } from "hono";
import type { Redis } from "ioredis";
import type { Pool } from "pg";

export interface HealthDependencyResult {
  status: "ok" | "error";
  latencyMs: number;
  error?: string;
}

export interface HealthDependencies {
  postgres: Pick<Pool, "query">;
  redis: Pick<Redis, "ping" | "status">;
  timeoutMs: number;
}

async function withTimeout<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timer: NodeJS.Timeout | undefined;

  const opPromise = operation();
  // Prevent unhandled rejection if timeout wins and opPromise rejects later.
  opPromise.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`${label} health check timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([opPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkPostgres(
  postgres: Pick<Pool, "query">,
  timeoutMs: number,
): Promise<HealthDependencyResult> {
  const start = performance.now();
  try {
    await withTimeout(() => postgres.query("SELECT 1"), timeoutMs, "postgres");
    return {
      status: "ok",
      latencyMs: Math.round(performance.now() - start),
    };
  } catch (err) {
    return {
      status: "error",
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : "Unknown postgres error",
    };
  }
}

async function checkRedis(
  redis: Pick<Redis, "ping" | "status">,
  timeoutMs: number,
): Promise<HealthDependencyResult> {
  const start = performance.now();
  try {
    if (redis.status === "end") {
      throw new Error("Redis connection is closed");
    }

    const pong = await withTimeout(() => redis.ping(), timeoutMs, "redis");
    if (pong !== "PONG") {
      throw new Error(`Unexpected PING response: ${String(pong)}`);
    }

    return {
      status: "ok",
      latencyMs: Math.round(performance.now() - start),
    };
  } catch (err) {
    return {
      status: "error",
      latencyMs: Math.round(performance.now() - start),
      error: err instanceof Error ? err.message : "Unknown redis error",
    };
  }
}

export function createHealthHandler(deps: HealthDependencies) {
  return async (c: Context) => {
    const [postgres, redis] = await Promise.all([
      checkPostgres(deps.postgres, deps.timeoutMs),
      checkRedis(deps.redis, deps.timeoutMs),
    ]);

    const healthy = postgres.status === "ok" && redis.status === "ok";

    return c.json(
      {
        status: healthy ? "ok" : "unhealthy",
        dependencies: {
          postgres,
          redis,
        },
      },
      healthy ? 200 : 503,
    );
  };
}

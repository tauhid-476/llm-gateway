import { Redis } from "ioredis";

export function createRedisClient(redisUrl: string): Redis {
  const client = new Redis(redisUrl, {
    connectTimeout: 1500,
    maxRetriesPerRequest: 1,
    lazyConnect: false,
    retryStrategy: (times) => Math.min(times * 200, 2000),
  });

  client.on("error", (err) => {
    console.error("[gateway:redis] connection error:", err.message);
  });

  return client;
}

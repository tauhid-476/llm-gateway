import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type {
  OpenAiChatCompletionRequest,
  OpenAiChatCompletionResponse,
} from "../providers/types.js";

export type PromptCacheRedisClient = Pick<Redis, "get" | "set">;

export interface CachedJsonCompletionEntry {
  kind: "json";
  status: number;
  body: OpenAiChatCompletionResponse;
  provider?: string;
  model?: string;
  cachedAt: string;
}

export interface CachedStreamCompletionEntry {
  kind: "stream";
  status: number;
  rawSse: string;
  provider?: string;
  model?: string;
  cachedAt: string;
}

export type CachedCompletionEntry = CachedJsonCompletionEntry | CachedStreamCompletionEntry;

export interface RedisPromptCacheOptions {
  redis: PromptCacheRedisClient;
  ttlSeconds?: number;
  keyPrefix?: string;
  maxEntryBytes?: number;
}

export interface PromptCache {
  readonly ttlSeconds: number;
  readonly enabled: boolean;
  isEligible(request: OpenAiChatCompletionRequest): boolean;
  buildKey(modelAlias: string, request: OpenAiChatCompletionRequest): string;
  get(key: string): Promise<CachedCompletionEntry | null>;
  set(key: string, entry: CachedCompletionEntry, ttlSeconds?: number): Promise<boolean>;
}

const DEFAULT_TTL_SECONDS = 3600;
const DEFAULT_KEY_PREFIX = "gw:cache:v1";
const DEFAULT_MAX_ENTRY_BYTES = 4 * 1024 * 1024; // 4 MiB

const NON_GENERATION_REQUEST_KEYS = new Set([
  "model",
  "messages",
  "stream",
  "stream_options",
  "user",
  "metadata",
  "store",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function canonicalJsonStringify(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return "null";
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === "string") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? "null" : canonicalJsonStringify(item)));
    return `[${items.join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const propVal = record[key];
      if (propVal === undefined) {
        continue;
      }
      parts.push(`${JSON.stringify(key)}:${canonicalJsonStringify(propVal)}`);
    }
    return `{${parts.join(",")}}`;
  }
  return "null";
}

function normalizeGenerationParams(
  request: OpenAiChatCompletionRequest,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};

  for (const key of Object.keys(request).sort()) {
    if (NON_GENERATION_REQUEST_KEYS.has(key)) {
      continue;
    }

    const rawValue = request[key];
    if (rawValue === undefined || rawValue === null) {
      continue;
    }

    // Normalize standard OpenAI defaults so omitted and explicit default match identically.
    if (key === "n" && rawValue === 1) {
      continue;
    }
    if (key === "top_p" && rawValue === 1) {
      continue;
    }
    if (key === "presence_penalty" && rawValue === 0) {
      continue;
    }
    if (key === "frequency_penalty" && rawValue === 0) {
      continue;
    }
    if (key === "stop" && Array.isArray(rawValue) && rawValue.length === 0) {
      continue;
    }

    normalized[key] = rawValue;
  }

  return normalized;
}

export function isPromptCacheEligible(request: OpenAiChatCompletionRequest): boolean {
  return (
    typeof request.temperature === "number" &&
    Number.isFinite(request.temperature) &&
    request.temperature === 0
  );
}

export function buildPromptCacheKey(options: {
  modelAlias: string;
  request: OpenAiChatCompletionRequest;
  keyPrefix?: string;
}): string {
  const prefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
  const canonicalInput = canonicalJsonStringify({
    v: 1,
    model: options.modelAlias.trim(),
    stream: options.request.stream === true,
    messages: options.request.messages,
    params: normalizeGenerationParams(options.request),
  });
  const digest = createHash("sha256").update(canonicalInput).digest("hex");
  return `${prefix}:${digest}`;
}

function isValidCachedEntry(candidate: unknown): candidate is CachedCompletionEntry {
  if (!isPlainObject(candidate)) {
    return false;
  }
  if (typeof candidate.status !== "number" || !Number.isFinite(candidate.status)) {
    return false;
  }
  if (typeof candidate.cachedAt !== "string") {
    return false;
  }
  if (candidate.kind === "json") {
    return isPlainObject(candidate.body);
  }
  if (candidate.kind === "stream") {
    return typeof candidate.rawSse === "string" && candidate.rawSse.length > 0;
  }
  return false;
}

export function splitSseFrames(rawSse: string): string[] {
  if (rawSse.length === 0) {
    return [];
  }

  const frames: string[] = [];
  let cursor = 0;

  while (cursor < rawSse.length) {
    const lfIdx = rawSse.indexOf("\n\n", cursor);
    const crlfIdx = rawSse.indexOf("\r\n\r\n", cursor);

    let nextEnd = -1;
    if (lfIdx !== -1 && (crlfIdx === -1 || lfIdx < crlfIdx)) {
      nextEnd = lfIdx + 2;
    } else if (crlfIdx !== -1) {
      nextEnd = crlfIdx + 4;
    }

    if (nextEnd === -1) {
      frames.push(rawSse.slice(cursor));
      break;
    }

    frames.push(rawSse.slice(cursor, nextEnd));
    cursor = nextEnd;
  }

  return frames;
}

export function createReplaySseStream(rawSse: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const frames = splitSseFrames(rawSse);
  let index = 0;

  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index >= frames.length) {
        controller.close();
        return;
      }
      controller.enqueue(encoder.encode(frames[index]!));
      index += 1;
      if (index >= frames.length) {
        controller.close();
      }
    },
  });
}

export function createRedisPromptCache(options: RedisPromptCacheOptions): PromptCache {
  const ttlSeconds = Math.max(0, Math.floor(options.ttlSeconds ?? DEFAULT_TTL_SECONDS));
  const keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;
  const maxEntryBytes = Math.max(1024, Math.floor(options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES));
  const enabled = ttlSeconds > 0;

  return {
    ttlSeconds,
    enabled,

    isEligible(request: OpenAiChatCompletionRequest): boolean {
      return enabled && isPromptCacheEligible(request);
    },

    buildKey(modelAlias: string, request: OpenAiChatCompletionRequest): string {
      return buildPromptCacheKey({
        modelAlias,
        request,
        keyPrefix,
      });
    },

    async get(key: string): Promise<CachedCompletionEntry | null> {
      if (!enabled) {
        return null;
      }

      const raw = await options.redis.get(key);
      if (!raw) {
        return null;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return null;
      }

      return isValidCachedEntry(parsed) ? parsed : null;
    },

    async set(
      key: string,
      entry: CachedCompletionEntry,
      ttlOverrideSeconds?: number,
    ): Promise<boolean> {
      const effectiveTtl =
        ttlOverrideSeconds !== undefined
          ? Math.max(0, Math.floor(ttlOverrideSeconds))
          : ttlSeconds;
      if (effectiveTtl <= 0) {
        return false;
      }

      const serialized = JSON.stringify(entry);
      if (Buffer.byteLength(serialized, "utf8") > maxEntryBytes) {
        return false;
      }

      await options.redis.set(key, serialized, "EX", effectiveTtl);
      return true;
    },
  };
}

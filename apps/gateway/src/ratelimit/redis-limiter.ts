import { createHash } from "node:crypto";
import type { Redis } from "ioredis";
import type { AuthenticatedVirtualKey } from "../auth/virtual-keys.js";
import { nanodollarsToUsd, parseUsdLimitToNanodollars } from "./pricing.js";

export type RateLimiterRedisClient = Pick<Redis, "eval" | "evalsha" | "get" | "hgetall">;

export type RateLimitRejectionReason =
  | "rpm_limit_exceeded"
  | "tpm_limit_exceeded"
  | "usd_budget_exceeded";

export interface RateLimitReconciliationInput {
  actualTokens: number;
  actualCostNanodollars: number;
}

export interface RateLimitReconciliationResult {
  virtualKeyId: string;
  estimatedTokens: number;
  actualTokens: number;
  deltaTokens: number;
  estimatedCostNanodollars: number;
  actualCostNanodollars: number;
  deltaCostNanodollars: number;
  updatedTpmBucket: number;
  updatedUsdNanodollars: number;
}

export interface RateLimitReservation {
  virtualKeyId: string;
  reservedAtSec: number;
  estimatedTokens: number;
  estimatedCostNanodollars: number;
  trackTpm: boolean;
  trackUsd: boolean;
  reconcile: (actual: RateLimitReconciliationInput) => Promise<RateLimitReconciliationResult | null>;
}

export type RateLimitAdmissionResult =
  | {
      allowed: true;
      reservation: RateLimitReservation | null;
      currentRpm: number;
      currentTpm: number;
      currentUsdNanodollars: number;
    }
  | {
      allowed: false;
      reason: RateLimitRejectionReason;
      retryAfterSeconds: number;
      currentRpm: number;
      currentTpm: number;
      currentUsdNanodollars: number;
    };

export interface RateLimitCheckInput {
  virtualKey: AuthenticatedVirtualKey;
  estimatedTokens: number;
  estimatedCostNanodollars: number;
}

export interface RateLimitUsageSnapshot {
  rpm: number;
  tpm: number;
  usdNanodollars: number;
  usdSpent: number;
}

export interface RedisRateLimiterOptions {
  redis: RateLimiterRedisClient;
  windowSeconds?: number;
  keyPrefix?: string;
  onReconcile?: (event: RateLimitReconciliationResult) => void | Promise<void>;
}

export interface RedisRateLimiter {
  admitAndReserve(input: RateLimitCheckInput): Promise<RateLimitAdmissionResult>;
  getUsageSnapshot(virtualKeyId: string): Promise<RateLimitUsageSnapshot>;
}

const DEFAULT_WINDOW_SECONDS = 60;
const DEFAULT_KEY_PREFIX = "gw:rl";

/**
 * Atomic admission & upfront reservation across RPM, TPM, and USD spend buckets.
 *
 * KEYS[1]: rpm hash key (1-second sub-buckets within sliding window)
 * KEYS[2]: tpm hash key (1-second sub-buckets within sliding window)
 * KEYS[3]: usd cumulative counter key (nanodollars)
 *
 * ARGV[1]: rpmLimit (integer >= 0, or -1 if unlimited)
 * ARGV[2]: tpmLimit (integer >= 0, or -1 if unlimited)
 * ARGV[3]: usdLimitNanodollars (integer >= 0, or -1 if unlimited)
 * ARGV[4]: estimatedTokens (integer >= 0)
 * ARGV[5]: estimatedCostNanodollars (integer >= 0)
 * ARGV[6]: windowSeconds (integer > 0)
 */
export const ADMIT_AND_RESERVE_LUA = `
pcall(redis.replicate_commands)

local rpmKey = KEYS[1]
local tpmKey = KEYS[2]
local usdKey = KEYS[3]

local rpmLimit = tonumber(ARGV[1])
local tpmLimit = tonumber(ARGV[2])
local usdLimit = tonumber(ARGV[3])
local estTokens = tonumber(ARGV[4])
local estCost = tonumber(ARGV[5])
local windowSec = tonumber(ARGV[6])

local redisTime = redis.call("TIME")
local nowSec = tonumber(redisTime[1])
local cutoffSec = nowSec - windowSec

local function pruneAndSum(hashKey)
  local raw = redis.call("HGETALL", hashKey)
  local total = 0
  local buckets = {}
  local expiredFields = {}
  for i = 1, #raw, 2 do
    local sec = tonumber(raw[i])
    local val = tonumber(raw[i + 1]) or 0
    if sec == nil or sec <= cutoffSec or val <= 0 then
      table.insert(expiredFields, raw[i])
    else
      total = total + val
      table.insert(buckets, { sec = sec, val = val })
    end
  end
  if #expiredFields > 0 then
    redis.call("HDEL", hashKey, unpack(expiredFields))
  end
  table.sort(buckets, function(a, b) return a.sec < b.sec end)
  return total, buckets
end

local function computeRetryAfter(buckets, currentTotal, needed, limit)
  local excess = (currentTotal + needed) - limit
  if excess <= 0 then
    return 1
  end
  local freed = 0
  for _, b in ipairs(buckets) do
    freed = freed + b.val
    if freed >= excess then
      local wait = (b.sec + windowSec) - nowSec
      if wait < 1 then
        wait = 1
      end
      return wait
    end
  end
  return windowSec
end

local currentRpm = 0
local rpmBuckets = {}
if rpmLimit >= 0 then
  currentRpm, rpmBuckets = pruneAndSum(rpmKey)
  if rpmLimit == 0 or (currentRpm + 1 > rpmLimit) then
    local retryAfter = computeRetryAfter(rpmBuckets, currentRpm, 1, rpmLimit)
    return { 0, "rpm_limit_exceeded", retryAfter, nowSec, currentRpm, 0, 0 }
  end
end

local currentTpm = 0
local tpmBuckets = {}
if tpmLimit >= 0 then
  currentTpm, tpmBuckets = pruneAndSum(tpmKey)
  if tpmLimit == 0 or (currentTpm + estTokens > tpmLimit) then
    local retryAfter = computeRetryAfter(tpmBuckets, currentTpm, estTokens, tpmLimit)
    return { 0, "tpm_limit_exceeded", retryAfter, nowSec, currentRpm, currentTpm, 0 }
  end
end

local currentUsd = 0
if usdLimit >= 0 then
  currentUsd = tonumber(redis.call("GET", usdKey) or "0") or 0
  if currentUsd < 0 then
    currentUsd = 0
  end
  if usdLimit == 0 or (currentUsd + estCost > usdLimit) then
    return { 0, "usd_budget_exceeded", 60, nowSec, currentRpm, currentTpm, currentUsd }
  end
end

local nowField = tostring(nowSec)
local ttl = windowSec * 2

local nextRpm = currentRpm
if rpmLimit >= 0 then
  redis.call("HINCRBY", rpmKey, nowField, 1)
  redis.call("EXPIRE", rpmKey, ttl)
  nextRpm = currentRpm + 1
end

local nextTpm = currentTpm
if tpmLimit >= 0 and estTokens > 0 then
  redis.call("HINCRBY", tpmKey, nowField, estTokens)
  redis.call("EXPIRE", tpmKey, ttl)
  nextTpm = currentTpm + estTokens
end

local nextUsd = currentUsd
if usdLimit >= 0 and estCost > 0 then
  nextUsd = redis.call("INCRBY", usdKey, estCost)
end

return { 1, "ok", 0, nowSec, nextRpm, nextTpm, nextUsd }
`;

/**
 * Atomic post-response / post-stream reconciliation.
 *
 * KEYS[1]: tpm hash key
 * KEYS[2]: usd cumulative counter key
 *
 * ARGV[1]: trackTpm ("1" or "0")
 * ARGV[2]: trackUsd ("1" or "0")
 * ARGV[3]: reservedAtSec
 * ARGV[4]: deltaTokens (actualTokens - estimatedTokens)
 * ARGV[5]: deltaCostNanodollars (actualCostNanodollars - estimatedCostNanodollars)
 * ARGV[6]: windowSeconds
 */
export const RECONCILE_USAGE_LUA = `
pcall(redis.replicate_commands)

local tpmKey = KEYS[1]
local usdKey = KEYS[2]

local trackTpm = tonumber(ARGV[1]) == 1
local trackUsd = tonumber(ARGV[2]) == 1
local reservedAtSec = tonumber(ARGV[3])
local deltaTokens = tonumber(ARGV[4])
local deltaCost = tonumber(ARGV[5])
local windowSec = tonumber(ARGV[6])

local redisTime = redis.call("TIME")
local nowSec = tonumber(redisTime[1])
local cutoffSec = nowSec - windowSec

local updatedTpmField = 0
if trackTpm and reservedAtSec > cutoffSec then
  local field = tostring(reservedAtSec)
  local currentFieldVal = tonumber(redis.call("HGET", tpmKey, field) or "0") or 0
  if deltaTokens ~= 0 then
    if currentFieldVal + deltaTokens <= 0 then
      redis.call("HDEL", tpmKey, field)
      updatedTpmField = 0
    else
      updatedTpmField = redis.call("HINCRBY", tpmKey, field, deltaTokens)
      redis.call("EXPIRE", tpmKey, windowSec * 2)
    end
  else
    updatedTpmField = currentFieldVal
  end
end

local updatedUsd = 0
if trackUsd then
  local currentUsd = tonumber(redis.call("GET", usdKey) or "0") or 0
  if deltaCost ~= 0 then
    if currentUsd + deltaCost <= 0 then
      redis.call("SET", usdKey, "0")
      updatedUsd = 0
    else
      updatedUsd = redis.call("INCRBY", usdKey, deltaCost)
    end
  else
    updatedUsd = currentUsd
  end
end

return { updatedTpmField, updatedUsd }
`;

const ADMIT_SHA = createHash("sha1").update(ADMIT_AND_RESERVE_LUA).digest("hex");
const RECONCILE_SHA = createHash("sha1").update(RECONCILE_USAGE_LUA).digest("hex");

async function runLuaScript(
  redis: RateLimiterRedisClient,
  script: string,
  sha: string,
  numKeys: number,
  ...keysAndArgs: Array<string | number>
): Promise<unknown> {
  if (typeof redis.evalsha === "function") {
    try {
      return await redis.evalsha(sha, numKeys, ...keysAndArgs);
    } catch (err) {
      if (!(err instanceof Error) || !err.message.includes("NOSCRIPT")) {
        throw err;
      }
    }
  }
  return await redis.eval(script, numKeys, ...keysAndArgs);
}

export function createRedisRateLimiter(options: RedisRateLimiterOptions): RedisRateLimiter {
  const windowSeconds = Math.max(1, Math.floor(options.windowSeconds ?? DEFAULT_WINDOW_SECONDS));
  const keyPrefix = options.keyPrefix ?? DEFAULT_KEY_PREFIX;

  const keysFor = (virtualKeyId: string) => ({
    rpmKey: `${keyPrefix}:rpm:${virtualKeyId}`,
    tpmKey: `${keyPrefix}:tpm:${virtualKeyId}`,
    usdKey: `${keyPrefix}:usd:${virtualKeyId}`,
  });

  return {
    async admitAndReserve(input: RateLimitCheckInput): Promise<RateLimitAdmissionResult> {
      const { virtualKey } = input;
      const rpmLimit =
        virtualKey.rpmLimit !== null && Number.isFinite(virtualKey.rpmLimit)
          ? Math.max(0, Math.floor(virtualKey.rpmLimit))
          : -1;
      const tpmLimit =
        virtualKey.tpmLimit !== null && Number.isFinite(virtualKey.tpmLimit)
          ? Math.max(0, Math.floor(virtualKey.tpmLimit))
          : -1;
      const usdLimit = parseUsdLimitToNanodollars(virtualKey.usdBudgetLimit) ?? -1;

      if (rpmLimit < 0 && tpmLimit < 0 && usdLimit < 0) {
        return {
          allowed: true,
          reservation: null,
          currentRpm: 0,
          currentTpm: 0,
          currentUsdNanodollars: 0,
        };
      }

      const estimatedTokens = Math.max(0, Math.round(input.estimatedTokens));
      const estimatedCostNanodollars = Math.max(0, Math.round(input.estimatedCostNanodollars));
      const { rpmKey, tpmKey, usdKey } = keysFor(virtualKey.id);

      const raw = (await runLuaScript(
        options.redis,
        ADMIT_AND_RESERVE_LUA,
        ADMIT_SHA,
        3,
        rpmKey,
        tpmKey,
        usdKey,
        rpmLimit,
        tpmLimit,
        usdLimit,
        estimatedTokens,
        estimatedCostNanodollars,
        windowSeconds,
      )) as Array<number | string>;

      const allowed = Number(raw[0]) === 1;
      const reason = String(raw[1]);
      const retryAfterSeconds = Math.max(1, Number(raw[2]) || 1);
      const reservedAtSec = Number(raw[3]) || Math.floor(Date.now() / 1000);
      const currentRpm = Number(raw[4]) || 0;
      const currentTpm = Number(raw[5]) || 0;
      const currentUsdNanodollars = Number(raw[6]) || 0;

      if (!allowed) {
        const rejectionReason: RateLimitRejectionReason =
          reason === "rpm_limit_exceeded" ||
          reason === "tpm_limit_exceeded" ||
          reason === "usd_budget_exceeded"
            ? reason
            : "rpm_limit_exceeded";

        return {
          allowed: false,
          reason: rejectionReason,
          retryAfterSeconds,
          currentRpm,
          currentTpm,
          currentUsdNanodollars,
        };
      }

      const trackTpm = tpmLimit >= 0;
      const trackUsd = usdLimit >= 0;
      let reconciled = false;

      const reservation: RateLimitReservation = {
        virtualKeyId: virtualKey.id,
        reservedAtSec,
        estimatedTokens,
        estimatedCostNanodollars,
        trackTpm,
        trackUsd,
        async reconcile(actual: RateLimitReconciliationInput) {
          if (reconciled) {
            return null;
          }
          reconciled = true;

          if (!trackTpm && !trackUsd) {
            return null;
          }

          const actualTokens = Math.max(0, Math.round(actual.actualTokens));
          const actualCostNanodollars = Math.max(0, Math.round(actual.actualCostNanodollars));
          const deltaTokens = actualTokens - estimatedTokens;
          const deltaCostNanodollars = actualCostNanodollars - estimatedCostNanodollars;

          const res = (await runLuaScript(
            options.redis,
            RECONCILE_USAGE_LUA,
            RECONCILE_SHA,
            2,
            tpmKey,
            usdKey,
            trackTpm ? 1 : 0,
            trackUsd ? 1 : 0,
            reservedAtSec,
            deltaTokens,
            deltaCostNanodollars,
            windowSeconds,
          )) as Array<number | string>;

          const event: RateLimitReconciliationResult = {
            virtualKeyId: virtualKey.id,
            estimatedTokens,
            actualTokens,
            deltaTokens,
            estimatedCostNanodollars,
            actualCostNanodollars,
            deltaCostNanodollars,
            updatedTpmBucket: Number(res[0]) || 0,
            updatedUsdNanodollars: Number(res[1]) || 0,
          };

          if (options.onReconcile) {
            try {
              await options.onReconcile(event);
            } catch {
              // Ignore telemetry hook errors so reconciliation remains safe.
            }
          }

          return event;
        },
      };

      return {
        allowed: true,
        reservation,
        currentRpm,
        currentTpm,
        currentUsdNanodollars,
      };
    },

    async getUsageSnapshot(virtualKeyId: string): Promise<RateLimitUsageSnapshot> {
      const { rpmKey, tpmKey, usdKey } = keysFor(virtualKeyId);
      const cutoffSec = Math.floor(Date.now() / 1000) - windowSeconds;

      const [rpmRaw, tpmRaw, usdRaw] = await Promise.all([
        options.redis.hgetall(rpmKey),
        options.redis.hgetall(tpmKey),
        options.redis.get(usdKey),
      ]);

      let rpm = 0;
      for (const [secStr, valStr] of Object.entries(rpmRaw)) {
        const sec = Number.parseInt(secStr, 10);
        const val = Number.parseInt(valStr, 10);
        if (Number.isFinite(sec) && sec > cutoffSec && Number.isFinite(val) && val > 0) {
          rpm += val;
        }
      }

      let tpm = 0;
      for (const [secStr, valStr] of Object.entries(tpmRaw)) {
        const sec = Number.parseInt(secStr, 10);
        const val = Number.parseInt(valStr, 10);
        if (Number.isFinite(sec) && sec > cutoffSec && Number.isFinite(val) && val > 0) {
          tpm += val;
        }
      }

      const usdNanodollars = Math.max(0, Number.parseInt(usdRaw ?? "0", 10) || 0);
      return {
        rpm,
        tpm,
        usdNanodollars,
        usdSpent: nanodollarsToUsd(usdNanodollars),
      };
    },
  };
}

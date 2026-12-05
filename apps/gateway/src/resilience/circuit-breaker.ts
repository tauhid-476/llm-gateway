export type CircuitState = "closed" | "open" | "half_open";

export interface CircuitBreakerConfig {
  /** Rolling window length in milliseconds for tracking failure/timeout rates. */
  windowMs: number;
  /** Minimum requests in the rolling window before evaluating failureRateThreshold. */
  minimumRequests: number;
  /** Failure rate threshold in [0, 1] that trips Closed -> Open once minimumRequests is met. */
  failureRateThreshold: number;
  /** Consecutive failures/timeouts that trip Closed -> Open regardless of prior successes. */
  consecutiveFailureThreshold: number;
  /** Cooldown period in milliseconds before Open transitions to Half-Open. */
  cooldownMs: number;
  /** Maximum concurrent probe requests allowed while Half-Open. */
  halfOpenMaxProbes: number;
  /** Consecutive successful probes required in Half-Open to return to Closed. */
  halfOpenSuccessThreshold: number;
}

export interface CircuitStateChangeEvent {
  provider: string;
  from: CircuitState;
  to: CircuitState;
  reason: string;
  timestampMs: number;
}

export interface CircuitBreakerOptions extends Partial<CircuitBreakerConfig> {
  now?: () => number;
  onStateChange?: (event: CircuitStateChangeEvent) => void;
}

export interface CircuitBreakerSnapshot {
  provider: string;
  state: CircuitState;
  windowTotal: number;
  windowFailures: number;
  failureRate: number;
  consecutiveFailures: number;
  openedAtMs: number | null;
  retryAfterMs: number;
  halfOpenActiveProbes: number;
  halfOpenSuccesses: number;
}

export type CircuitPermit =
  | {
      allowed: true;
      state: CircuitState;
      onSuccess: () => void;
      onFailure: () => void;
      onCancel: () => void;
    }
  | {
      allowed: false;
      state: "open" | "half_open";
      retryAfterMs: number;
      retryAfterSeconds: number;
    };

export interface CircuitBreakerRegistry {
  acquirePermit(provider: string): CircuitPermit;
  getState(provider: string): CircuitState;
  getSnapshot(provider: string): CircuitBreakerSnapshot;
  listSnapshots(): Record<string, CircuitBreakerSnapshot>;
  reset(provider?: string): void;
}

export const DEFAULT_CIRCUIT_BREAKER_CONFIG: CircuitBreakerConfig = {
  windowMs: 60_000,
  minimumRequests: 5,
  failureRateThreshold: 0.5,
  consecutiveFailureThreshold: 5,
  cooldownMs: 30_000,
  halfOpenMaxProbes: 1,
  halfOpenSuccessThreshold: 1,
};

interface OutcomeSample {
  atMs: number;
  ok: boolean;
}

interface ProviderCircuitRecord {
  state: CircuitState;
  samples: OutcomeSample[];
  consecutiveFailures: number;
  openedAtMs: number | null;
  halfOpenActiveProbes: number;
  halfOpenSuccesses: number;
}

function normalizeConfig(options?: Partial<CircuitBreakerConfig>): CircuitBreakerConfig {
  const windowMs =
    typeof options?.windowMs === "number" && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? Math.floor(options.windowMs)
      : DEFAULT_CIRCUIT_BREAKER_CONFIG.windowMs;
  const minimumRequests =
    typeof options?.minimumRequests === "number" &&
    Number.isFinite(options.minimumRequests) &&
    options.minimumRequests >= 1
      ? Math.floor(options.minimumRequests)
      : DEFAULT_CIRCUIT_BREAKER_CONFIG.minimumRequests;
  const failureRateThreshold =
    typeof options?.failureRateThreshold === "number" &&
    Number.isFinite(options.failureRateThreshold) &&
    options.failureRateThreshold > 0 &&
    options.failureRateThreshold <= 1
      ? options.failureRateThreshold
      : DEFAULT_CIRCUIT_BREAKER_CONFIG.failureRateThreshold;
  const consecutiveFailureThreshold =
    typeof options?.consecutiveFailureThreshold === "number" &&
    Number.isFinite(options.consecutiveFailureThreshold) &&
    options.consecutiveFailureThreshold >= 1
      ? Math.floor(options.consecutiveFailureThreshold)
      : DEFAULT_CIRCUIT_BREAKER_CONFIG.consecutiveFailureThreshold;
  const cooldownMs =
    typeof options?.cooldownMs === "number" &&
    Number.isFinite(options.cooldownMs) &&
    options.cooldownMs > 0
      ? Math.floor(options.cooldownMs)
      : DEFAULT_CIRCUIT_BREAKER_CONFIG.cooldownMs;
  const halfOpenMaxProbes =
    typeof options?.halfOpenMaxProbes === "number" &&
    Number.isFinite(options.halfOpenMaxProbes) &&
    options.halfOpenMaxProbes >= 1
      ? Math.floor(options.halfOpenMaxProbes)
      : DEFAULT_CIRCUIT_BREAKER_CONFIG.halfOpenMaxProbes;
  const halfOpenSuccessThreshold =
    typeof options?.halfOpenSuccessThreshold === "number" &&
    Number.isFinite(options.halfOpenSuccessThreshold) &&
    options.halfOpenSuccessThreshold >= 1
      ? Math.floor(options.halfOpenSuccessThreshold)
      : DEFAULT_CIRCUIT_BREAKER_CONFIG.halfOpenSuccessThreshold;

  return {
    windowMs,
    minimumRequests,
    failureRateThreshold,
    consecutiveFailureThreshold,
    cooldownMs,
    halfOpenMaxProbes,
    halfOpenSuccessThreshold,
  };
}

export function createCircuitBreakerRegistry(
  options?: CircuitBreakerOptions,
): CircuitBreakerRegistry {
  const cfg = normalizeConfig(options);
  const now = options?.now ?? (() => Date.now());
  const records = new Map<string, ProviderCircuitRecord>();

  const getOrCreate = (provider: string): ProviderCircuitRecord => {
    let record = records.get(provider);
    if (!record) {
      record = {
        state: "closed",
        samples: [],
        consecutiveFailures: 0,
        openedAtMs: null,
        halfOpenActiveProbes: 0,
        halfOpenSuccesses: 0,
      };
      records.set(provider, record);
    }
    return record;
  };

  const pruneWindow = (record: ProviderCircuitRecord, currentMs: number) => {
    const cutoff = currentMs - cfg.windowMs;
    if (record.samples.length === 0) {
      return;
    }
    let firstValid = 0;
    while (firstValid < record.samples.length && record.samples[firstValid]!.atMs <= cutoff) {
      firstValid += 1;
    }
    if (firstValid > 0) {
      record.samples.splice(0, firstValid);
    }
  };

  const transition = (
    provider: string,
    record: ProviderCircuitRecord,
    to: CircuitState,
    reason: string,
    currentMs: number,
  ) => {
    const from = record.state;
    if (from === to) {
      return;
    }
    record.state = to;

    if (to === "open") {
      record.openedAtMs = currentMs;
      record.halfOpenActiveProbes = 0;
      record.halfOpenSuccesses = 0;
    } else if (to === "half_open") {
      record.halfOpenActiveProbes = 0;
      record.halfOpenSuccesses = 0;
    } else if (to === "closed") {
      record.openedAtMs = null;
      record.halfOpenActiveProbes = 0;
      record.halfOpenSuccesses = 0;
      record.consecutiveFailures = 0;
      record.samples = [];
    }

    if (options?.onStateChange) {
      try {
        options.onStateChange({
          provider,
          from,
          to,
          reason,
          timestampMs: currentMs,
        });
      } catch {
        // Ignore telemetry hook errors so circuit transitions stay safe.
      }
    }
  };

  const refreshOpenCooldown = (
    provider: string,
    record: ProviderCircuitRecord,
    currentMs: number,
  ) => {
    if (record.state === "open" && record.openedAtMs !== null) {
      if (currentMs - record.openedAtMs >= cfg.cooldownMs) {
        transition(provider, record, "half_open", "cooldown_elapsed", currentMs);
      }
    }
  };

  const evaluateClosedFailureThreshold = (
    provider: string,
    record: ProviderCircuitRecord,
    currentMs: number,
  ) => {
    pruneWindow(record, currentMs);
    const total = record.samples.length;
    const failures = record.samples.reduce((acc, s) => (s.ok ? acc : acc + 1), 0);
    const failureRate = total > 0 ? failures / total : 0;

    if (record.consecutiveFailures >= cfg.consecutiveFailureThreshold) {
      transition(provider, record, "open", "consecutive_failures_threshold", currentMs);
      return;
    }

    if (total >= cfg.minimumRequests && failureRate >= cfg.failureRateThreshold) {
      transition(provider, record, "open", "failure_rate_threshold", currentMs);
    }
  };

  const buildSnapshot = (
    provider: string,
    record: ProviderCircuitRecord,
    currentMs: number,
  ): CircuitBreakerSnapshot => {
    refreshOpenCooldown(provider, record, currentMs);
    pruneWindow(record, currentMs);

    const windowTotal = record.samples.length;
    const windowFailures = record.samples.reduce((acc, s) => (s.ok ? acc : acc + 1), 0);
    const failureRate = windowTotal > 0 ? windowFailures / windowTotal : 0;
    const retryAfterMs =
      record.state === "open" && record.openedAtMs !== null
        ? Math.max(0, cfg.cooldownMs - (currentMs - record.openedAtMs))
        : 0;

    return {
      provider,
      state: record.state,
      windowTotal,
      windowFailures,
      failureRate,
      consecutiveFailures: record.consecutiveFailures,
      openedAtMs: record.openedAtMs,
      retryAfterMs,
      halfOpenActiveProbes: record.halfOpenActiveProbes,
      halfOpenSuccesses: record.halfOpenSuccesses,
    };
  };

  return {
    acquirePermit(provider: string): CircuitPermit {
      const currentMs = now();
      const record = getOrCreate(provider);
      refreshOpenCooldown(provider, record, currentMs);

      if (record.state === "open") {
        const elapsed = record.openedAtMs !== null ? currentMs - record.openedAtMs : 0;
        const retryAfterMs = Math.max(1, cfg.cooldownMs - elapsed);
        return {
          allowed: false,
          state: "open",
          retryAfterMs,
          retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)),
        };
      }

      if (record.state === "half_open") {
        if (record.halfOpenActiveProbes >= cfg.halfOpenMaxProbes) {
          return {
            allowed: false,
            state: "half_open",
            retryAfterMs: 1000,
            retryAfterSeconds: 1,
          };
        }

        record.halfOpenActiveProbes += 1;
        let settled = false;

        return {
          allowed: true,
          state: "half_open",
          onSuccess: () => {
            if (settled) return;
            settled = true;
            record.halfOpenActiveProbes = Math.max(0, record.halfOpenActiveProbes - 1);
            if (record.state !== "half_open") {
              return;
            }
            record.halfOpenSuccesses += 1;
            if (record.halfOpenSuccesses >= cfg.halfOpenSuccessThreshold) {
              transition(provider, record, "closed", "half_open_probe_succeeded", now());
            }
          },
          onFailure: () => {
            if (settled) return;
            settled = true;
            record.halfOpenActiveProbes = Math.max(0, record.halfOpenActiveProbes - 1);
            if (record.state !== "half_open") {
              return;
            }
            transition(provider, record, "open", "half_open_probe_failed", now());
          },
          onCancel: () => {
            if (settled) return;
            settled = true;
            record.halfOpenActiveProbes = Math.max(0, record.halfOpenActiveProbes - 1);
          },
        };
      }

      // Closed state
      let settled = false;
      return {
        allowed: true,
        state: "closed",
        onSuccess: () => {
          if (settled) return;
          settled = true;
          const finishMs = now();
          if (record.state !== "closed") {
            return;
          }
          pruneWindow(record, finishMs);
          record.samples.push({ atMs: finishMs, ok: true });
          record.consecutiveFailures = 0;
        },
        onFailure: () => {
          if (settled) return;
          settled = true;
          const finishMs = now();
          if (record.state !== "closed") {
            return;
          }
          pruneWindow(record, finishMs);
          record.samples.push({ atMs: finishMs, ok: false });
          record.consecutiveFailures += 1;
          evaluateClosedFailureThreshold(provider, record, finishMs);
        },
        onCancel: () => {
          if (settled) return;
          settled = true;
        },
      };
    },

    getState(provider: string): CircuitState {
      const record = getOrCreate(provider);
      refreshOpenCooldown(provider, record, now());
      return record.state;
    },

    getSnapshot(provider: string): CircuitBreakerSnapshot {
      const record = getOrCreate(provider);
      return buildSnapshot(provider, record, now());
    },

    listSnapshots(): Record<string, CircuitBreakerSnapshot> {
      const currentMs = now();
      const out: Record<string, CircuitBreakerSnapshot> = {};
      for (const [provider, record] of records.entries()) {
        out[provider] = buildSnapshot(provider, record, currentMs);
      }
      return out;
    },

    reset(provider?: string): void {
      if (provider !== undefined) {
        records.delete(provider);
        return;
      }
      records.clear();
    },
  };
}

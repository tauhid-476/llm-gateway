import { describe, expect, it } from "vitest";
import { loadConfig } from "../../apps/gateway/src/config.js";
import {
  createCircuitBreakerRegistry,
  type CircuitStateChangeEvent,
} from "../../apps/gateway/src/resilience/index.js";

describe("per-provider circuit breaker", () => {
  it("trips Closed -> Open on consecutive failures and isolates providers", () => {
    let nowMs = 1_000;
    const events: CircuitStateChangeEvent[] = [];

    const registry = createCircuitBreakerRegistry({
      windowMs: 60_000,
      minimumRequests: 10,
      failureRateThreshold: 0.5,
      consecutiveFailureThreshold: 3,
      cooldownMs: 5_000,
      now: () => nowMs,
      onStateChange: (ev) => events.push(ev),
    });

    for (let i = 0; i < 2; i += 1) {
      const permit = registry.acquirePermit("mock");
      expect(permit.allowed).toBe(true);
      if (permit.allowed) {
        permit.onFailure();
      }
      expect(registry.getState("mock")).toBe("closed");
    }

    const third = registry.acquirePermit("mock");
    expect(third.allowed).toBe(true);
    if (third.allowed) {
      third.onFailure();
    }

    expect(registry.getState("mock")).toBe("open");
    expect(registry.getState("openai")).toBe("closed");

    const blocked = registry.acquirePermit("mock");
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.state).toBe("open");
      expect(blocked.retryAfterMs).toBe(5_000);
      expect(blocked.retryAfterSeconds).toBe(5);
    }

    expect(events).toEqual([
      {
        provider: "mock",
        from: "closed",
        to: "open",
        reason: "consecutive_failures_threshold",
        timestampMs: 1_000,
      },
    ]);
  });

  it("trips Closed -> Open on rolling window failure rate and prunes expired samples", () => {
    let nowMs = 0;
    const registry = createCircuitBreakerRegistry({
      windowMs: 10_000,
      minimumRequests: 4,
      failureRateThreshold: 0.5,
      consecutiveFailureThreshold: 10,
      cooldownMs: 2_000,
      now: () => nowMs,
    });

    // Record 2 old failures at t=0,100
    for (const ts of [0, 100]) {
      nowMs = ts;
      const p = registry.acquirePermit("mock");
      if (p.allowed) p.onFailure();
    }

    // Advance past windowMs so old failures expire; record 3 successes and 1 failure (25% failure rate)
    nowMs = 12_000;
    for (let i = 0; i < 3; i += 1) {
      const p = registry.acquirePermit("mock");
      if (p.allowed) p.onSuccess();
    }
    const p4 = registry.acquirePermit("mock");
    if (p4.allowed) p4.onFailure();
    expect(registry.getState("mock")).toBe("closed");

    // One more failure makes rolling window 3 successes / 2 failures => 40% (still closed)
    nowMs = 12_100;
    const p5 = registry.acquirePermit("mock");
    if (p5.allowed) p5.onFailure();
    expect(registry.getState("mock")).toBe("closed");

    // One more failure makes rolling window 3 successes / 3 failures => 50% >= 0.5 => trips Open
    nowMs = 12_200;
    const p6 = registry.acquirePermit("mock");
    if (p6.allowed) p6.onFailure();
    expect(registry.getState("mock")).toBe("open");
    expect(registry.getSnapshot("mock").windowFailures).toBe(3);
  });

  it("evaluates failureRateThreshold >= 0.5 only once minimumRequests is reached", () => {
    let nowMs = 1_000;
    const registry = createCircuitBreakerRegistry({
      windowMs: 60_000,
      minimumRequests: 4,
      failureRateThreshold: 0.5,
      consecutiveFailureThreshold: 10,
      cooldownMs: 2_000,
      now: () => nowMs,
    });

    // 1 success, 2 failures => 66% failure rate, but total=3 < minimumRequests=4 => stays closed
    const s1 = registry.acquirePermit("gemini");
    if (s1.allowed) s1.onSuccess();
    const f1 = registry.acquirePermit("gemini");
    if (f1.allowed) f1.onFailure();
    const f2 = registry.acquirePermit("gemini");
    if (f2.allowed) f2.onFailure();
    expect(registry.getState("gemini")).toBe("closed");

    // 4th request is a failure => total=4, rate=3/4=0.75 >= 0.5 => opens
    const f3 = registry.acquirePermit("gemini");
    if (f3.allowed) f3.onFailure();
    expect(registry.getState("gemini")).toBe("open");
  });

  it("transitions Open -> Half-Open after cooldown, limits concurrent probes, and supports recovery or re-opening", () => {
    let nowMs = 10_000;
    const events: CircuitStateChangeEvent[] = [];
    const registry = createCircuitBreakerRegistry({
      windowMs: 60_000,
      minimumRequests: 2,
      failureRateThreshold: 0.5,
      consecutiveFailureThreshold: 2,
      cooldownMs: 1_000,
      halfOpenMaxProbes: 1,
      halfOpenSuccessThreshold: 1,
      now: () => nowMs,
      onStateChange: (ev) => events.push(ev),
    });

    // Trip Open at t=10_000
    for (let i = 0; i < 2; i += 1) {
      const p = registry.acquirePermit("openai");
      if (p.allowed) p.onFailure();
    }
    expect(registry.getState("openai")).toBe("open");

    // Before cooldown elapses
    nowMs = 10_999;
    expect(registry.acquirePermit("openai").allowed).toBe(false);

    // At cooldown elapsed -> Half-Open, allows 1 probe
    nowMs = 11_000;
    const probe1 = registry.acquirePermit("openai");
    expect(probe1.allowed).toBe(true);
    if (probe1.allowed) {
      expect(probe1.state).toBe("half_open");
    }

    // Concurrent caller while probe1 is in-flight is rejected
    const concurrent = registry.acquirePermit("openai");
    expect(concurrent.allowed).toBe(false);
    if (!concurrent.allowed) {
      expect(concurrent.state).toBe("half_open");
    }

    // Cancelled probe releases slot without changing state
    if (probe1.allowed) {
      probe1.onCancel();
    }
    expect(registry.getState("openai")).toBe("half_open");

    // Failed probe re-opens circuit
    const probe2 = registry.acquirePermit("openai");
    expect(probe2.allowed).toBe(true);
    nowMs = 11_050;
    if (probe2.allowed) {
      probe2.onFailure();
    }
    expect(registry.getState("openai")).toBe("open");
    expect(registry.acquirePermit("openai").allowed).toBe(false);

    // Wait another cooldown -> Half-Open -> probe succeeds -> Closed
    nowMs = 12_050;
    const probe3 = registry.acquirePermit("openai");
    expect(probe3.allowed).toBe(true);
    if (probe3.allowed) {
      probe3.onSuccess();
    }
    expect(registry.getState("openai")).toBe("closed");

    // Verify full state transition sequence
    expect(events.map((e) => `${e.from}->${e.to}`)).toEqual([
      "closed->open",
      "open->half_open",
      "half_open->open",
      "open->half_open",
      "half_open->closed",
    ]);
  });

  it("parses circuit breaker configuration fields in loadConfig", () => {
    const defaults = loadConfig({});
    expect(defaults.circuitBreakerWindowMs).toBe(60_000);
    expect(defaults.circuitBreakerMinimumRequests).toBe(5);
    expect(defaults.circuitBreakerFailureRateThreshold).toBe(0.5);
    expect(defaults.circuitBreakerConsecutiveFailureThreshold).toBe(5);
    expect(defaults.circuitBreakerCooldownMs).toBe(30_000);
    expect(defaults.circuitBreakerHalfOpenMaxProbes).toBe(1);
    expect(defaults.circuitBreakerHalfOpenSuccessThreshold).toBe(1);

    const custom = loadConfig({
      CIRCUIT_BREAKER_WINDOW_MS: "15000",
      CIRCUIT_BREAKER_MINIMUM_REQUESTS: "3",
      CIRCUIT_BREAKER_FAILURE_RATE_THRESHOLD: "0.75",
      CIRCUIT_BREAKER_CONSECUTIVE_FAILURE_THRESHOLD: "4",
      CIRCUIT_BREAKER_COOLDOWN_MS: "5000",
      CIRCUIT_BREAKER_HALF_OPEN_MAX_PROBES: "2",
      CIRCUIT_BREAKER_HALF_OPEN_SUCCESS_THRESHOLD: "2",
    });
    expect(custom.circuitBreakerWindowMs).toBe(15_000);
    expect(custom.circuitBreakerMinimumRequests).toBe(3);
    expect(custom.circuitBreakerFailureRateThreshold).toBe(0.75);
    expect(custom.circuitBreakerConsecutiveFailureThreshold).toBe(4);
    expect(custom.circuitBreakerCooldownMs).toBe(5_000);
    expect(custom.circuitBreakerHalfOpenMaxProbes).toBe(2);
    expect(custom.circuitBreakerHalfOpenSuccessThreshold).toBe(2);
  });
});

import { check } from "k6";
import http from "k6/http";
import { Counter, Trend } from "k6/metrics";
import { createVirtualKey, revokeVirtualKey } from "./lib/admin.js";
import { GATEWAY_URL, getHeader, MOCK_LLM_URL } from "./lib/config.js";
import { buildSummaryOutput, formatCountSummary, formatTrendSummary } from "./lib/summary.js";

const TARGET_RPS = Number.parseInt(__ENV.K6_LATENCY_RPS || "50", 10);
const DURATION = __ENV.K6_LATENCY_DURATION || "10s";
const PRE_ALLOCATED_VUS = Number.parseInt(__ENV.K6_LATENCY_VUS || "10", 10);
const MAX_VUS = Number.parseInt(__ENV.K6_LATENCY_MAX_VUS || "25", 10);
const MAX_OVERHEAD_MS = Number.parseFloat(__ENV.K6_MAX_OVERHEAD_MS || "10");

const baselineLatencyMs = new Trend("baseline_latency_ms", true);
const gatewayLatencyMs = new Trend("gateway_latency_ms", true);
const gatewayOverheadMs = new Trend("gateway_overhead_ms", true);
const passthroughSamples = new Counter("passthrough_samples");

export const options = {
  scenarios: {
    passthrough_overhead: {
      executor: "constant-arrival-rate",
      rate: TARGET_RPS,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: PRE_ALLOCATED_VUS,
      maxVUs: MAX_VUS,
    },
  },
  thresholds: {
    gateway_overhead_ms: [`p(50)<${MAX_OVERHEAD_MS}`, `p(95)<${MAX_OVERHEAD_MS}`],
    http_req_failed: ["rate==0"],
    checks: ["rate==1"],
  },
};

function callDirectMock(vu, iter) {
  const payload = JSON.stringify({
    model: "mock-fast",
    messages: [{ role: "user", content: `latency-probe-${vu}-${iter}` }],
    max_tokens: 24,
    temperature: 0.7,
    stream: false,
  });

  return http.post(`${MOCK_LLM_URL}/v1/chat/completions`, payload, {
    headers: {
      "Content-Type": "application/json",
      "x-mock-ttft-ms": "0",
      "x-mock-chunk-delay-ms": "0",
      "x-mock-response": "ok",
    },
    tags: { target: "mock_direct" },
  });
}

function callGateway(rawKey, vu, iter) {
  const payload = JSON.stringify({
    model: "fast",
    messages: [{ role: "user", content: `latency-probe-${vu}-${iter}` }],
    max_tokens: 24,
    temperature: 0.7,
    stream: false,
  });

  return http.post(`${GATEWAY_URL}/v1/chat/completions`, payload, {
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${rawKey}`,
      "x-mock-ttft-ms": "0",
      "x-mock-chunk-delay-ms": "0",
      "x-mock-response": "ok",
    },
    tags: { target: "gateway" },
  });
}

export function setup() {
  const created = createVirtualKey({
    name: `k6-latency-${Date.now()}`,
    rpmLimit: 100000,
    tpmLimit: 100000000,
    usdBudgetLimit: "1000.00",
  });

  // Warm up connection pools, JIT, Postgres prepared plans, and Redis Lua script cache.
  for (let i = 0; i < 20; i += 1) {
    const directWarmup = callDirectMock(0, i);
    const gwWarmup = callGateway(created.rawKey, 0, i);
    if (directWarmup.status !== 200 || gwWarmup.status !== 200) {
      throw new Error(
        `Warmup failed (direct=${directWarmup.status}, gateway=${gwWarmup.status})`,
      );
    }
  }

  return {
    keyId: created.id,
    rawKey: created.rawKey,
  };
}

export default function (data) {
  let directRes;
  let gwRes;

  // Alternate request order across iterations to prevent systematic ordering bias.
  if (__ITER % 2 === 0) {
    directRes = callDirectMock(__VU, __ITER);
    gwRes = callGateway(data.rawKey, __VU, __ITER);
  } else {
    gwRes = callGateway(data.rawKey, __VU, __ITER);
    directRes = callDirectMock(__VU, __ITER);
  }

  const directOk = check(directRes, {
    "direct mock status is 200": (r) => r.status === 200,
    "direct mock returns assistant message": (r) => {
      try {
        const body = r.json();
        return Boolean(body && body.choices && body.choices[0]?.message?.content);
      } catch {
        return false;
      }
    },
  });

  const gwOk = check(gwRes, {
    "gateway status is 200": (r) => r.status === 200,
    "gateway cache bypassed (MISS)": (r) =>
      getHeader(r.headers, "x-gateway-cache") === "MISS",
    "gateway routed to mock provider": (r) =>
      getHeader(r.headers, "x-gateway-provider") === "mock",
    "gateway returns assistant message": (r) => {
      try {
        const body = r.json();
        return Boolean(body && body.choices && body.choices[0]?.message?.content);
      } catch {
        return false;
      }
    },
  });

  if (directOk && gwOk) {
    const directMs = directRes.timings.duration;
    const gwMs = gwRes.timings.duration;
    baselineLatencyMs.add(directMs);
    gatewayLatencyMs.add(gwMs);
    gatewayOverheadMs.add(gwMs - directMs);
    passthroughSamples.add(1);
  }
}

export function teardown(data) {
  revokeVirtualKey(data?.keyId);
}

export function handleSummary(data) {
  return buildSummaryOutput("Non-Streaming Latency Overhead", data, (metrics) => [
    formatCountSummary("Paired samples", metrics.passthrough_samples),
    formatTrendSummary("Baseline (Mock LLM direct)", metrics.baseline_latency_ms),
    formatTrendSummary("Gateway passthrough", metrics.gateway_latency_ms),
    formatTrendSummary("Gateway overhead (gateway - direct)", metrics.gateway_overhead_ms),
  ]);
}

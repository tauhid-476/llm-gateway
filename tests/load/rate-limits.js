import { check } from "k6";
import http from "k6/http";
import { Counter } from "k6/metrics";
import { createVirtualKey, revokeVirtualKey } from "./lib/admin.js";
import { GATEWAY_URL, getHeader } from "./lib/config.js";
import { buildSummaryOutput, formatCountSummary } from "./lib/summary.js";

const RPM_LIMIT = 20;
const RPM_BURST_TOTAL = 50;

const TPM_LIMIT = 200;
const TPM_TOKENS_PER_REQ = 20; // 9 estimated prompt + 11 max_tokens = 20; mock actual = 10 + 10 = 20
const TPM_EXPECTED_ALLOWED = TPM_LIMIT / TPM_TOKENS_PER_REQ; // 10
const TPM_BURST_TOTAL = 25;

// mock-fast pricing: $1.00 / 1M input, $2.00 / 1M output
// "hi" (2 chars) => prompt = 3 + 4 + ceil(2/4) = 8 tokens ($0.000008)
// max_tokens = 496 => completion = 496 tokens ($0.000992)
// total per request = $0.001000 (1,000,000 nanodollars)
const USD_BUDGET_LIMIT = "0.010000";
const USD_EXPECTED_ALLOWED = 10;
const USD_BURST_TOTAL = 25;

const rpm200Count = new Counter("rpm_200_count");
const rpm429Count = new Counter("rpm_429_count");
const tpm200Count = new Counter("tpm_200_count");
const tpm429Count = new Counter("tpm_429_count");
const usd200Count = new Counter("usd_200_count");
const usd429Count = new Counter("usd_429_count");
const unexpectedStatusCount = new Counter("rate_limit_unexpected_status");

const allowedOrRateLimited = http.expectedStatuses(200, 429);

export const options = {
  scenarios: {
    rpm_burst: {
      executor: "shared-iterations",
      vus: 25,
      iterations: RPM_BURST_TOTAL,
      maxDuration: "30s",
      startTime: "0s",
      exec: "testRpmBurst",
    },
    tpm_burst: {
      executor: "shared-iterations",
      vus: 25,
      iterations: TPM_BURST_TOTAL,
      maxDuration: "30s",
      startTime: "2s",
      exec: "testTpmBurst",
    },
    usd_burst: {
      executor: "shared-iterations",
      vus: 25,
      iterations: USD_BURST_TOTAL,
      maxDuration: "30s",
      startTime: "4s",
      exec: "testUsdBurst",
    },
  },
  thresholds: {
    rpm_200_count: [`count==${RPM_LIMIT}`],
    rpm_429_count: [`count==${RPM_BURST_TOTAL - RPM_LIMIT}`],
    tpm_200_count: [`count==${TPM_EXPECTED_ALLOWED}`],
    tpm_429_count: [`count==${TPM_BURST_TOTAL - TPM_EXPECTED_ALLOWED}`],
    usd_200_count: [`count==${USD_EXPECTED_ALLOWED}`],
    usd_429_count: [`count==${USD_BURST_TOTAL - USD_EXPECTED_ALLOWED}`],
    rate_limit_unexpected_status: ["count==0"],
    http_req_failed: ["rate==0"],
    checks: ["rate==1"],
  },
};

function parseRetryAfter(res) {
  const raw = getHeader(res.headers, "retry-after");
  const parsed = Number.parseInt(String(raw || ""), 10);
  return Number.isFinite(parsed) && parsed >= 1;
}

function parseErrorCode(res) {
  try {
    return res.json()?.error?.code;
  } catch {
    return null;
  }
}

export function setup() {
  const suffix = Date.now();
  const rpmKey = createVirtualKey({
    name: `k6-rl-rpm-${suffix}`,
    rpmLimit: RPM_LIMIT,
    tpmLimit: null,
    usdBudgetLimit: null,
  });
  const tpmKey = createVirtualKey({
    name: `k6-rl-tpm-${suffix}`,
    rpmLimit: null,
    tpmLimit: TPM_LIMIT,
    usdBudgetLimit: null,
  });
  const usdKey = createVirtualKey({
    name: `k6-rl-usd-${suffix}`,
    rpmLimit: null,
    tpmLimit: null,
    usdBudgetLimit: USD_BUDGET_LIMIT,
  });

  return {
    rpmKey,
    tpmKey,
    usdKey,
  };
}

export function testRpmBurst(data) {
  const res = http.post(
    `${GATEWAY_URL}/v1/chat/completions`,
    JSON.stringify({
      model: "fast",
      messages: [{ role: "user", content: `rpm-burst-${__VU}-${__ITER}` }],
      max_tokens: 8,
      temperature: 0.7,
    }),
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${data.rpmKey.rawKey}`,
        "x-mock-ttft-ms": "0",
        "x-mock-chunk-delay-ms": "0",
        "x-mock-response": "ok",
      },
      responseCallback: allowedOrRateLimited,
      tags: { scenario: "rpm_burst" },
    },
  );

  if (res.status === 200) {
    rpm200Count.add(1);
  } else if (res.status === 429) {
    rpm429Count.add(1);
  } else {
    unexpectedStatusCount.add(1);
  }

  check(res, {
    "RPM status is 200 or 429": (r) => r.status === 200 || r.status === 429,
    "RPM 429 includes Retry-After and rpm_limit_exceeded": (r) =>
      r.status !== 429 ||
      (parseRetryAfter(r) &&
        getHeader(r.headers, "x-gateway-cache") === "MISS" &&
        parseErrorCode(r) === "rpm_limit_exceeded"),
  });
}

export function testTpmBurst(data) {
  const res = http.post(
    `${GATEWAY_URL}/v1/chat/completions`,
    JSON.stringify({
      model: "fast",
      messages: [{ role: "user", content: "hello" }],
      max_tokens: 11,
      temperature: 0.7,
    }),
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${data.tpmKey.rawKey}`,
        "x-mock-ttft-ms": "0",
        "x-mock-chunk-delay-ms": "0",
        "x-mock-prompt-tokens": "10",
        "x-mock-completion-tokens": "10",
        "x-mock-response": "ok",
      },
      responseCallback: allowedOrRateLimited,
      tags: { scenario: "tpm_burst" },
    },
  );

  if (res.status === 200) {
    tpm200Count.add(1);
  } else if (res.status === 429) {
    tpm429Count.add(1);
  } else {
    unexpectedStatusCount.add(1);
  }

  check(res, {
    "TPM status is 200 or 429": (r) => r.status === 200 || r.status === 429,
    "TPM 429 includes Retry-After and tpm_limit_exceeded": (r) =>
      r.status !== 429 ||
      (parseRetryAfter(r) &&
        getHeader(r.headers, "x-gateway-cache") === "MISS" &&
        parseErrorCode(r) === "tpm_limit_exceeded"),
  });
}

export function testUsdBurst(data) {
  const res = http.post(
    `${GATEWAY_URL}/v1/chat/completions`,
    JSON.stringify({
      model: "fast",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 496,
      temperature: 0.7,
    }),
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${data.usdKey.rawKey}`,
        "x-mock-ttft-ms": "0",
        "x-mock-chunk-delay-ms": "0",
        "x-mock-prompt-tokens": "8",
        "x-mock-completion-tokens": "496",
        "x-mock-response": "ok",
      },
      responseCallback: allowedOrRateLimited,
      tags: { scenario: "usd_burst" },
    },
  );

  if (res.status === 200) {
    usd200Count.add(1);
  } else if (res.status === 429) {
    usd429Count.add(1);
  } else {
    unexpectedStatusCount.add(1);
  }

  check(res, {
    "USD status is 200 or 429": (r) => r.status === 200 || r.status === 429,
    "USD 429 includes Retry-After and usd_budget_exceeded": (r) =>
      r.status !== 429 ||
      (parseRetryAfter(r) &&
        getHeader(r.headers, "x-gateway-cache") === "MISS" &&
        parseErrorCode(r) === "usd_budget_exceeded"),
  });
}

export function teardown(data) {
  revokeVirtualKey(data?.rpmKey?.id);
  revokeVirtualKey(data?.tpmKey?.id);
  revokeVirtualKey(data?.usdKey?.id);
}

export function handleSummary(data) {
  return buildSummaryOutput("Burst RPM / TPM / USD Rate-Limit Enforcement", data, (metrics) => [
    `RPM burst (limit=${RPM_LIMIT}, total=${RPM_BURST_TOTAL}): 200=${metrics.rpm_200_count?.values?.count ?? 0}, 429=${metrics.rpm_429_count?.values?.count ?? 0}`,
    `TPM burst (limit=${TPM_LIMIT}, total=${TPM_BURST_TOTAL}): 200=${metrics.tpm_200_count?.values?.count ?? 0}, 429=${metrics.tpm_429_count?.values?.count ?? 0}`,
    `USD burst (limit=$${USD_BUDGET_LIMIT}, total=${USD_BURST_TOTAL}): 200=${metrics.usd_200_count?.values?.count ?? 0}, 429=${metrics.usd_429_count?.values?.count ?? 0}`,
    formatCountSummary("Unexpected statuses", metrics.rate_limit_unexpected_status),
  ]);
}

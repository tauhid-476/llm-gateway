import { check } from "k6";
import http from "k6/http";
import { Counter, Trend } from "k6/metrics";
import { createVirtualKey, revokeVirtualKey } from "./lib/admin.js";
import { GATEWAY_URL, getHeader } from "./lib/config.js";
import { buildSummaryOutput, formatCountSummary, formatTrendSummary } from "./lib/summary.js";

const VUS = Number.parseInt(__ENV.K6_SSE_VUS || "25", 10);
const ITERATIONS_PER_VU = Number.parseInt(__ENV.K6_SSE_ITERATIONS || "25", 10);
const EXPECTED_TOTAL_STREAMS = VUS * ITERATIONS_PER_VU;

const sseStreamsCompleted = new Counter("sse_streams_completed");
const sseIncompleteStreams = new Counter("sse_incomplete_streams");
const sseChunksExpected = new Counter("sse_chunks_expected");
const sseChunksReceived = new Counter("sse_chunks_received");
const sseDroppedChunks = new Counter("sse_dropped_chunks");
const sseTtftMs = new Trend("sse_ttft_ms", true);
const sseStreamDurationMs = new Trend("sse_stream_duration_ms", true);

export const options = {
  scenarios: {
    concurrent_sse_streams: {
      executor: "per-vu-iterations",
      vus: VUS,
      iterations: ITERATIONS_PER_VU,
      maxDuration: "3m",
    },
  },
  thresholds: {
    sse_dropped_chunks: ["count==0"],
    sse_incomplete_streams: ["count==0"],
    sse_streams_completed: [`count==${EXPECTED_TOTAL_STREAMS}`],
    sse_ttft_ms: ["p(95)<250"],
    http_req_failed: ["rate==0"],
    checks: ["rate==1"],
  },
};

function parseSseStreamBody(rawBody) {
  const lines = String(rawBody || "").split(/\r?\n/);
  let contentChunkCount = 0;
  let totalDataEvents = 0;
  let reconstructed = "";
  let sawRoleChunk = false;
  let sawFinishChunk = false;
  let sawUsageChunk = false;
  let sawDone = false;
  let parseErrors = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) {
      continue;
    }

    const payload = line.slice(5).trim();
    if (!payload) {
      continue;
    }

    if (payload === "[DONE]") {
      sawDone = true;
      continue;
    }

    totalDataEvents += 1;

    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      parseErrors += 1;
      continue;
    }

    if (parsed.usage && typeof parsed.usage.total_tokens === "number") {
      sawUsageChunk = true;
    }

    const firstChoice = Array.isArray(parsed.choices) ? parsed.choices[0] : null;
    if (!firstChoice) {
      continue;
    }

    const delta = firstChoice.delta || {};
    if (delta.role === "assistant" && delta.content === "") {
      sawRoleChunk = true;
    }
    if (typeof delta.content === "string" && delta.content.length > 0) {
      contentChunkCount += 1;
      reconstructed += delta.content;
    }
    if (firstChoice.finish_reason === "stop") {
      sawFinishChunk = true;
    }
  }

  return {
    contentChunkCount,
    totalDataEvents,
    reconstructed,
    sawRoleChunk,
    sawFinishChunk,
    sawUsageChunk,
    sawDone,
    parseErrors,
  };
}

export function setup() {
  const created = createVirtualKey({
    name: `k6-sse-${Date.now()}`,
    rpmLimit: null,
    tpmLimit: null,
    usdBudgetLimit: null,
  });

  // Warmup single stream so pools & routes are hot.
  const warmup = http.post(
    `${GATEWAY_URL}/v1/chat/completions`,
    JSON.stringify({
      model: "fast",
      messages: [{ role: "user", content: "sse-warmup" }],
      stream: true,
      temperature: 0.7,
    }),
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${created.rawKey}`,
        "x-mock-ttft-ms": "0",
        "x-mock-chunk-delay-ms": "0",
        "x-mock-response": "warmup ok",
      },
      tags: { target: "gateway_sse_warmup" },
    },
  );

  if (warmup.status !== 200) {
    throw new Error(`SSE warmup failed with status ${warmup.status}: ${warmup.body}`);
  }

  return {
    keyId: created.id,
    rawKey: created.rawKey,
  };
}

export default function (data) {
  const expectedText = `vu${__VU}-iter${__ITER} alpha bravo charlie delta echo foxtrot golf hotel india juliet kilo lima`;
  const expectedParts = expectedText.split(/(\s+)/).filter((part) => part.length > 0);
  const expectedContentChunks = expectedParts.length;

  const res = http.post(
    `${GATEWAY_URL}/v1/chat/completions`,
    JSON.stringify({
      model: "fast",
      messages: [{ role: "user", content: `stream-probe-${__VU}-${__ITER}` }],
      stream: true,
      temperature: 0.7,
    }),
    {
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${data.rawKey}`,
        "x-mock-ttft-ms": "10",
        "x-mock-chunk-delay-ms": "4",
        "x-mock-response": expectedText,
      },
      tags: { target: "gateway_sse" },
    },
  );

  const parsed = parseSseStreamBody(res.body);
  const missingContentChunks = Math.max(0, expectedContentChunks - parsed.contentChunkCount);
  const exactMatch = parsed.reconstructed === expectedText;
  const streamValid =
    res.status === 200 &&
    parsed.parseErrors === 0 &&
    parsed.sawRoleChunk &&
    parsed.sawFinishChunk &&
    parsed.sawUsageChunk &&
    parsed.sawDone &&
    missingContentChunks === 0 &&
    exactMatch;

  sseChunksExpected.add(expectedContentChunks);
  sseChunksReceived.add(parsed.contentChunkCount);

  if (streamValid) {
    sseStreamsCompleted.add(1);
  } else {
    sseIncompleteStreams.add(1);
    sseDroppedChunks.add(Math.max(missingContentChunks, exactMatch ? 0 : 1));
  }

  sseTtftMs.add(res.timings.waiting);
  sseStreamDurationMs.add(res.timings.duration);

  check(res, {
    "SSE status is 200": (r) => r.status === 200,
    "SSE content-type is text/event-stream": (r) =>
      String(getHeader(r.headers, "content-type") || "").includes("text/event-stream"),
    "SSE cache bypassed (MISS)": (r) => getHeader(r.headers, "x-gateway-cache") === "MISS",
    "SSE JSON chunks valid (0 parse errors)": () => parsed.parseErrors === 0,
    "SSE saw role + finish + usage + [DONE]": () =>
      parsed.sawRoleChunk && parsed.sawFinishChunk && parsed.sawUsageChunk && parsed.sawDone,
    "SSE zero dropped chunks & exact content match": () =>
      missingContentChunks === 0 && exactMatch,
  });
}

export function teardown(data) {
  revokeVirtualKey(data?.keyId);
}

export function handleSummary(data) {
  return buildSummaryOutput("Concurrent SSE Streaming Stability", data, (metrics) => [
    formatCountSummary("Streams completed", metrics.sse_streams_completed),
    formatCountSummary("Incomplete streams", metrics.sse_incomplete_streams),
    formatCountSummary("Content chunks expected", metrics.sse_chunks_expected),
    formatCountSummary("Content chunks received", metrics.sse_chunks_received),
    formatCountSummary("Dropped/corrupted chunks", metrics.sse_dropped_chunks),
    formatTrendSummary("SSE TTFT (waiting)", metrics.sse_ttft_ms),
    formatTrendSummary("SSE total stream duration", metrics.sse_stream_duration_ms),
  ]);
}

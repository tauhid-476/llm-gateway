import { K6_SUMMARY_OUT } from "./config.js";

function fmtNum(value, decimals = 2) {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return "n/a";
  }
  return value.toFixed(decimals);
}

function formatThresholds(metricName, thresholds) {
  if (!thresholds || typeof thresholds !== "object") {
    return [];
  }
  return Object.entries(thresholds).map(([expr, result]) => {
    const ok = result && result.ok === true;
    return `  ${ok ? "PASS" : "FAIL"}  ${metricName} (${expr})`;
  });
}

export function buildSummaryOutput(suiteName, data, metricLinesBuilder) {
  const lines = [];
  lines.push("");
  lines.push(`=== k6 Load Test Summary: ${suiteName} ===`);

  const metricLines = metricLinesBuilder ? metricLinesBuilder(data.metrics || {}) : [];
  for (const line of metricLines) {
    lines.push(`  ${line}`);
  }

  const thresholdLines = [];
  for (const [metricName, metric] of Object.entries(data.metrics || {})) {
    if (metric && metric.thresholds) {
      thresholdLines.push(...formatThresholds(metricName, metric.thresholds));
    }
  }

  if (thresholdLines.length > 0) {
    lines.push("Thresholds:");
    lines.push(...thresholdLines);
  }

  const checksMetric = data.metrics?.checks?.values;
  if (checksMetric) {
    const passes = checksMetric.passes ?? 0;
    const fails = checksMetric.fails ?? 0;
    const total = passes + fails;
    const rate = total > 0 ? (passes / total) * 100 : 100;
    lines.push(`Checks: ${passes}/${total} passed (${fmtNum(rate, 2)}%)`);
  }

  lines.push("");

  const output = {
    stdout: `${lines.join("\n")}\n`,
  };

  if (K6_SUMMARY_OUT) {
    output[K6_SUMMARY_OUT] = JSON.stringify(data, null, 2);
  }

  return output;
}

export function formatTrendSummary(label, metric, unit = "ms") {
  const v = metric?.values;
  if (!v) {
    return `${label}: n/a`;
  }
  const p50 = v["p(50)"] ?? v.med;
  return `${label}: p50=${fmtNum(p50)}${unit} p95=${fmtNum(v["p(95)"])}${unit} avg=${fmtNum(v.avg)}${unit} min=${fmtNum(v.min)}${unit} max=${fmtNum(v.max)}${unit}`;
}

export function formatCountSummary(label, metric) {
  const v = metric?.values;
  if (!v) {
    return `${label}: n/a`;
  }
  return `${label}: ${v.count ?? 0}`;
}

#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..", "..");

const SUITES = [
  {
    id: "latency",
    name: "Non-Streaming Latency Overhead",
    script: "latency-overhead.js",
  },
  {
    id: "sse",
    name: "Concurrent SSE Streaming Stability",
    script: "sse-streaming.js",
  },
  {
    id: "rate-limits",
    name: "Burst RPM / TPM / USD Rate Limits",
    script: "rate-limits.js",
  },
];

function parseArgs(argv) {
  const args = argv.slice(2).filter((arg) => arg !== "--");
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "Usage: pnpm test:load [-- <suite>...]",
        "",
        "Available suites:",
        "  latency       Non-streaming passthrough latency overhead (<10ms)",
        "  sse           Concurrent SSE streaming stability (0 dropped chunks)",
        "  rate-limits   Burst RPM, TPM, and USD rate-limit 429 enforcement",
        "",
        "Environment variables:",
        "  GATEWAY_URL       Gateway URL for preflight / local k6 (default: http://localhost:8080)",
        "  MOCK_LLM_URL      Mock LLM URL for preflight / local k6 (default: http://localhost:4000)",
        "  ADMIN_API_KEY     Admin API key (default: gw-admin-dev-secret)",
        "  K6_RUNNER         auto | local | docker (default: auto)",
        "  K6_DOCKER_IMAGE   Docker image when using docker runner (default: grafana/k6:latest)",
      ].join("\n"),
    );
    process.exit(0);
  }

  if (args.length === 0) {
    return SUITES;
  }

  const selected = [];
  for (const arg of args) {
    const match = SUITES.find((suite) => suite.id === arg || suite.script === arg);
    if (!match) {
      console.error(`Unknown load test suite '${arg}'. Valid suites: ${SUITES.map((s) => s.id).join(", ")}`);
      process.exit(2);
    }
    if (!selected.includes(match)) {
      selected.push(match);
    }
  }
  return selected;
}

function commandExists(cmd, checkArgs = ["--version"]) {
  const res = spawnSync(cmd, checkArgs, { stdio: "ignore" });
  return res.status === 0;
}

function detectComposeNetwork() {
  const cidRes = spawnSync("docker", ["compose", "ps", "-q", "gateway"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  if (cidRes.status !== 0) {
    return null;
  }
  const containerId = cidRes.stdout.trim().split(/\s+/)[0];
  if (!containerId) {
    return null;
  }
  const netRes = spawnSync(
    "docker",
    [
      "inspect",
      "-f",
      "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}",
      containerId,
    ],
    { encoding: "utf8" },
  );
  if (netRes.status !== 0) {
    return null;
  }
  const network = netRes.stdout.trim().split(/\s+/)[0];
  return network || null;
}

function toDockerHostUrl(rawUrl) {
  return rawUrl
    .replace("://localhost", "://host.docker.internal")
    .replace("://127.0.0.1", "://host.docker.internal");
}

async function checkHealth(gatewayUrl, mockLlmUrl, adminApiKey) {
  const checkEndpoint = async (label, url, headers = {}) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(url, { headers, signal: controller.signal });
      if (!res.ok) {
        throw new Error(`${label} returned HTTP ${res.status}`);
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        `Preflight check failed for ${label} (${url}): ${reason}\n` +
          "Ensure the Docker Compose stack is running and healthy ('pnpm compose:up').",
      );
    } finally {
      clearTimeout(timer);
    }
  };

  await checkEndpoint("gateway /health", `${gatewayUrl}/health`);
  await checkEndpoint("mock-llm /health", `${mockLlmUrl}/health`);
  await checkEndpoint("gateway /admin/session", `${gatewayUrl}/admin/session`, {
    Authorization: `Bearer ${adminApiKey}`,
  });
}

function runCommandStreaming(cmd, args) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
    child.on("close", (code) => {
      resolve(code ?? 1);
    });
    child.on("error", (err) => {
      console.error(`Failed to launch ${cmd}: ${err.message}`);
      resolve(1);
    });
  });
}

function resolveRunner() {
  const requested = (process.env.K6_RUNNER || "auto").trim().toLowerCase();
  const hasLocalK6 = commandExists("k6", ["version"]);
  const hasDocker = commandExists("docker", ["info"]);

  if (requested === "local") {
    if (!hasLocalK6) {
      throw new Error("K6_RUNNER=local was requested, but 'k6' was not found on PATH.");
    }
    return { mode: "local" };
  }

  if (requested === "docker") {
    if (!hasDocker) {
      throw new Error("K6_RUNNER=docker was requested, but Docker daemon is not available.");
    }
    return { mode: "docker", composeNetwork: detectComposeNetwork() };
  }

  if (hasLocalK6) {
    return { mode: "local" };
  }
  if (hasDocker) {
    return { mode: "docker", composeNetwork: detectComposeNetwork() };
  }

  throw new Error(
    "Neither local 'k6' nor a running Docker daemon was found. Install k6 or start Docker.",
  );
}

function formatSuiteHighlight(suiteId, summary) {
  const m = summary?.metrics || {};
  const fmt = (val) => (typeof val === "number" && Number.isFinite(val) ? val.toFixed(2) : "n/a");

  if (suiteId === "latency") {
    const oh = m.gateway_overhead_ms?.values;
    const p50 = oh ? (oh["p(50)"] ?? oh.med) : undefined;
    return `overhead p50=${fmt(p50)}ms, p95=${fmt(oh?.["p(95)"])}ms, samples=${m.passthrough_samples?.values?.count ?? 0}`;
  }
  if (suiteId === "sse") {
    const completed = m.sse_streams_completed?.values?.count ?? 0;
    const dropped = m.sse_dropped_chunks?.values?.count ?? 0;
    const chunks = m.sse_chunks_received?.values?.count ?? 0;
    return `streams=${completed}, chunks=${chunks}, dropped=${dropped}`;
  }
  if (suiteId === "rate-limits") {
    const rpm200 = m.rpm_200_count?.values?.count ?? 0;
    const rpm429 = m.rpm_429_count?.values?.count ?? 0;
    const tpm200 = m.tpm_200_count?.values?.count ?? 0;
    const tpm429 = m.tpm_429_count?.values?.count ?? 0;
    const usd200 = m.usd_200_count?.values?.count ?? 0;
    const usd429 = m.usd_429_count?.values?.count ?? 0;
    return `RPM ${rpm200}/${rpm429}, TPM ${tpm200}/${tpm429}, USD ${usd200}/${usd429} (200/429)`;
  }
  return "";
}

function countThresholds(summary) {
  let passed = 0;
  let failed = 0;
  for (const metric of Object.values(summary?.metrics || {})) {
    if (!metric || !metric.thresholds) continue;
    for (const result of Object.values(metric.thresholds)) {
      if (result && result.ok === true) passed += 1;
      else failed += 1;
    }
  }
  return { passed, failed };
}

async function main() {
  const suitesToRun = parseArgs(process.argv);
  const hostGatewayUrl = (process.env.GATEWAY_URL || "http://localhost:8080").replace(/\/+$/, "");
  const hostMockUrl = (process.env.MOCK_LLM_URL || "http://localhost:4000").replace(/\/+$/, "");
  const adminApiKey = (process.env.ADMIN_API_KEY || "gw-admin-dev-secret").trim();
  const dockerImage = (process.env.K6_DOCKER_IMAGE || "grafana/k6:latest").trim();

  console.log("Checking gateway & mock-llm health...");
  await checkHealth(hostGatewayUrl, hostMockUrl, adminApiKey);

  const runner = resolveRunner();
  const summaryDir = mkdtempSync(path.join(os.tmpdir(), "llm-gateway-k6-"));

  console.log(
    `Running ${suitesToRun.length} k6 suite(s) via ${
      runner.mode === "local"
        ? "local k6"
        : runner.composeNetwork
          ? `docker (${dockerImage}, network=${runner.composeNetwork})`
          : `docker (${dockerImage}, host-gateway)`
    }...`,
  );

  const results = [];
  const passthroughEnvVars = Object.entries(process.env).filter(
    ([key]) => key.startsWith("K6_") && !["K6_RUNNER", "K6_DOCKER_IMAGE", "K6_SUMMARY_OUT"].includes(key),
  );

  try {
    for (const suite of suitesToRun) {
      const startedAt = Date.now();
      const hostSummaryPath = path.join(summaryDir, `${suite.id}-summary.json`);
      let exitCode = 1;

      console.log(`\n--- Running [${suite.id}] ${suite.name} ---`);

      if (runner.mode === "local") {
        const prevEnv = { ...process.env };
        try {
          process.env.GATEWAY_URL = hostGatewayUrl;
          process.env.MOCK_LLM_URL = hostMockUrl;
          process.env.ADMIN_API_KEY = adminApiKey;
          process.env.K6_SUMMARY_OUT = hostSummaryPath;
          exitCode = await runCommandStreaming("k6", [
            "run",
            path.join(__dirname, suite.script),
          ]);
        } finally {
          process.env = prevEnv;
        }
      } else {
        const useComposeDns = Boolean(runner.composeNetwork) && !process.env.GATEWAY_URL;
        const containerGatewayUrl = useComposeDns
          ? "http://gateway:8080"
          : toDockerHostUrl(hostGatewayUrl);
        const containerMockUrl = useComposeDns
          ? "http://mock-llm:4000"
          : toDockerHostUrl(hostMockUrl);

        const dockerArgs = ["run", "--rm"];
        if (runner.composeNetwork) {
          dockerArgs.push("--network", runner.composeNetwork);
        } else {
          dockerArgs.push("--add-host=host.docker.internal:host-gateway");
        }
        dockerArgs.push(
          "-v",
          `${__dirname}:/scripts:ro`,
          "-v",
          `${summaryDir}:/results`,
          "-e",
          `GATEWAY_URL=${containerGatewayUrl}`,
          "-e",
          `MOCK_LLM_URL=${containerMockUrl}`,
          "-e",
          `ADMIN_API_KEY=${adminApiKey}`,
          "-e",
          `K6_SUMMARY_OUT=/results/${suite.id}-summary.json`,
        );

        for (const [k, v] of passthroughEnvVars) {
          if (v !== undefined) {
            dockerArgs.push("-e", `${k}=${v}`);
          }
        }

        dockerArgs.push(dockerImage, "run", `/scripts/${suite.script}`);
        exitCode = await runCommandStreaming("docker", dockerArgs);
      }

      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
      let summary = null;
      if (existsSync(hostSummaryPath)) {
        try {
          summary = JSON.parse(readFileSync(hostSummaryPath, "utf8"));
        } catch {
          summary = null;
        }
      }

      const thresholds = countThresholds(summary);
      const passed = exitCode === 0 && thresholds.failed === 0;
      results.push({
        suite,
        passed,
        exitCode,
        elapsedSec,
        thresholds,
        highlight: formatSuiteHighlight(suite.id, summary),
      });
    }
  } finally {
    rmSync(summaryDir, { recursive: true, force: true });
  }

  console.log("\n========================================");
  console.log("k6 Load Test Suite Results");
  console.log("========================================");
  for (const r of results) {
    const status = r.passed ? "PASS" : "FAIL";
    const thresholdInfo = `${r.thresholds.passed}/${r.thresholds.passed + r.thresholds.failed} thresholds`;
    console.log(
      `[${status}] ${r.suite.name} (${r.elapsedSec}s, ${thresholdInfo}) - ${r.highlight}`,
    );
  }

  const anyFailed = results.some((r) => !r.passed);
  console.log("========================================");
  console.log(anyFailed ? "Overall result: FAIL" : "Overall result: PASS");

  process.exit(anyFailed ? 1 : 0);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});

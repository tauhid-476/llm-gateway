# 11: Automated k6 Load-Testing Suite

**What to build:** Build an automated `k6` load-testing suite against the Docker Compose + Mock LLM stack to verify gateway latency overhead, concurrent SSE streaming stability, and rate-limiter accuracy with reproducible numbers.

**Blocked by:** 05: Estimate-and-Reconcile Atomic Redis Rate Limiter (RPM, TPM, USD), 06: Exact-Match Redis Prompt Caching, 07: Multi-Provider Failover & Per-Provider Circuit Breaker, 09: OpenTelemetry Tracing, Prometheus /metrics & Grafana + Jaeger Stack

**Status:** ready-for-agent

- [ ] `k6` load test scripts exercise non-streaming latency overhead, concurrent SSE streaming stability, and burst RPM/TPM/USD rate-limit enforcement.
- [ ] Automated thresholds assert gateway passthrough overhead stays under ~10ms, zero dropped SSE chunks occur under concurrent load, and rate limits enforce accurate `429` caps.
- [ ] A `pnpm` script or single documented command runs the `k6` suite against the local Docker Compose stack and outputs reproducible pass/fail results.

# 09: OpenTelemetry Tracing, Prometheus /metrics & Grafana + Jaeger Stack

**What to build:** Instrument the Node.js 22+ Hono gateway with the OpenTelemetry SDK using GenAI semantic conventions, expose a Prometheus `/metrics` scrape endpoint, and wire Jaeger, Prometheus, and a pre-provisioned Grafana dashboard into Docker Compose so live telemetry works out of the box.

**Blocked by:** 05: Estimate-and-Reconcile Atomic Redis Rate Limiter (RPM, TPM, USD), 06: Exact-Match Redis Prompt Caching, 07: Multi-Provider Failover & Per-Provider Circuit Breaker

**Status:** ready-for-agent

- [ ] OpenTelemetry SDK produces distributed traces with child spans for auth, cache lookup, rate-limit check, upstream call, and fallback hops, annotated with GenAI attributes (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`).
- [ ] Traces export via OTLP to Jaeger running in the Docker Compose stack.
- [ ] `GET /metrics` exposes Prometheus metrics for TTFT histograms, end-to-end latency (p95/p99), token burn rate, USD spend rate, error rates by provider, circuit breaker state, and cache hit ratio.
- [ ] Docker Compose starts Prometheus (scraping `/metrics`) and Grafana with a pre-provisioned gateway dashboard available immediately without manual setup.
- [ ] Integration test asserts against exported OTel telemetry and `/metrics` output after gateway requests to verify GenAI span attributes and TTFT, token, cache, and fallback metric increments.

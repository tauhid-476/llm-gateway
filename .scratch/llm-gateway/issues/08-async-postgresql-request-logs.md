# 08: Async PostgreSQL Request & Usage Logging

**What to build:** Persist an append-only `request_logs` audit row in PostgreSQL for every gateway request without blocking the hot request or streaming path on database writes.

**Blocked by:** 05: Estimate-and-Reconcile Atomic Redis Rate Limiter (RPM, TPM, USD), 06: Exact-Match Redis Prompt Caching, 07: Multi-Provider Failover & Per-Provider Circuit Breaker

**Status:** completed

- [x] Drizzle schema defines an append-only `request_logs` table storing virtual key ID, model alias, resolved provider, input/output tokens, estimated USD cost, TTFT, total latency, HTTP status, cache hit flag, fallback count, and timestamp.
- [x] Usage logs flush asynchronously after response/stream completion so PostgreSQL latency never adds to request TTFT or response time.
- [x] Graceful shutdown flushes buffered/pending log entries before the gateway process exits.
- [x] Integration tests verify accurate `request_logs` rows in PostgreSQL for normal completions, cache hits (`cache_hit = true`), rate-limited rejections (`429`), and failed-over requests (`fallback_count > 0`).

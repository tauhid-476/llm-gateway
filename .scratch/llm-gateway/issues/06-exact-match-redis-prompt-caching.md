# 06: Exact-Match Redis Prompt Caching

**What to build:** Cache exact-match deterministic chat completion responses (e.g., `temperature === 0`) in Redis keyed by a normalized hash of model alias, messages, and generation parameters, serving identical repeat requests in milliseconds with `X-Gateway-Cache: HIT` at zero upstream cost or rate-limit burn.

**Blocked by:** 05: Estimate-and-Reconcile Atomic Redis Rate Limiter (RPM, TPM, USD)

**Status:** ready-for-agent

- [ ] Cache key derives deterministically from a normalized hash of model alias, messages, and generation parameters, with configurable Redis TTL.
- [ ] Eligible deterministic requests return `X-Gateway-Cache: MISS` on first execution and persist the completed response (supporting both non-streaming JSON and replayable SSE streams).
- [ ] Subsequent identical eligible requests return `X-Gateway-Cache: HIT`, replay the cached JSON or SSE stream, make zero upstream calls, and do not consume upstream TPM/USD budget.
- [ ] Non-eligible requests (e.g., `temperature > 0`) bypass cache reads/writes and return `X-Gateway-Cache: MISS`.
- [ ] Integration test verifies `MISS` followed by `HIT` for both non-streaming and streaming deterministic requests while asserting upstream request count remains at 1.

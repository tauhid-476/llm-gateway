# 05: Estimate-and-Reconcile Atomic Redis Rate Limiter (RPM, TPM, USD)

**What to build:** Enforce per-virtual-key RPM (requests per minute), TPM (tokens per minute), and USD spend budgets atomically in Redis via Lua scripts, reserving estimated consumption upfront on admission and reconciling actual token/USD usage asynchronously once the response or stream completes.

**Blocked by:** 03: Zero-Buffering SSE Streaming Passthrough

**Status:** ready-for-agent

- [ ] Virtual API keys support configurable per-key RPM, TPM, and USD budget limits.
- [ ] Admission check executes atomically in a Redis Lua script: estimates prompt tokens + `max_tokens` (or default ceiling) and checks/reserves against RPM, TPM, and USD buckets together.
- [ ] Requests exceeding RPM, TPM, or USD limits are rejected immediately with `429 Too Many Requests` and a `Retry-After` header without calling the upstream provider.
- [ ] Post-response and post-stream reconciliation asynchronously adjusts Redis buckets to refund unused reserved tokens/USD (or record excess usage) without blocking client delivery.
- [ ] Concurrency integration test firing 50+ parallel streaming and non-streaming requests against a tight TPM/USD budget verifies zero budget overruns and accurate post-stream refunds.

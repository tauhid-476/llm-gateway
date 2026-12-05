# 07: Multi-Provider Failover & Per-Provider Circuit Breaker

**What to build:** Support ordered provider fallback chains per logical model alias (e.g., OpenAI -> Gemini -> Mock) with automatic retry on `429`, `5xx`, network error, or configurable TTFT timeout *before* the first SSE byte reaches the client, paired with a per-provider `Closed` / `Open` / `Half-Open` circuit breaker.

**Blocked by:** 03: Zero-Buffering SSE Streaming Passthrough, 04: OpenAI & Gemini Upstream Provider Adapters

**Status:** ready-for-agent

- [ ] Model alias routing policies support ordered fallback chains of upstream providers/models and a configurable TTFT timeout threshold.
- [ ] When the primary provider returns `429`, `5xx`, a network error, or exceeds the TTFT timeout before the first byte is streamed to the client, the gateway retries on the next fallback provider.
- [ ] Mid-stream failover never occurs once the first SSE token chunk has been sent to the client.
- [ ] Per-provider circuit breaker tracks rolling failure/timeout rates, trips from `Closed` to `Open` when crossing the threshold (bypassing the unhealthy provider immediately), and enters `Half-Open` after a cooldown period to probe recovery.
- [ ] Integration tests using Mock LLM error and delay headers verify automatic fallback on `429`/`500`/TTFT timeout, circuit opening after threshold failures, and half-open recovery.

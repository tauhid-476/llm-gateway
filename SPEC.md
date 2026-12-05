*(Note: No issue tracker or triage label vocabulary is configured in this session—if you're running this workflow inside `t3code`/your local agent, run `/setup-matt-pocock-skills` to wire up your tracker and `ready-for-agent` label. Below is the complete spec ready to publish.)*

### Proposed Testing Seams (Quick Check)

Because this is a greenfield system, the highest-leverage architecture uses **two primary seams** (keeping the surface area minimal):

1. **HTTP Gateway Seam (`POST /v1/chat/completions` & Admin API):** End-to-end integration tests hitting the real Hono HTTP server backed by real Dockerized **Redis** and **PostgreSQL**, with the **Mock LLM Upstream Server** acting as the only boundary fake. This tests auth, Redis Lua rate limiting, caching, SSE streaming passthrough, failover, circuit breaking, and usage logging as external behavior.
2. **Telemetry Export Seam (OpenTelemetry Exporter):** An in-memory or local OTLP collector/Prometheus scrape endpoint (`/metrics`) asserted against after HTTP requests complete, verifying span attributes and TTFT/latency histograms without coupling tests to internal instrumentation helpers.

---

## Problem Statement

Engineering teams integrating Large Language Models (LLMs) into production applications face four recurring operational problems when calling provider APIs directly:

* **Uncontrolled spend and abuse:** Standard request-per-minute (RPM) rate limits fail for LLMs because token counts vary by orders of magnitude across requests, and actual token usage is unknown until a streamed response completes.
* **Fragile availability:** Upstream providers frequently return `429 Too Many Requests`, `5xx` errors, or suffer severe Time-to-First-Token (TTFT) degradation, causing cascading failures in user-facing apps.
* **Zero visibility:** Teams lack unified observability into p95 latency, TTFT, token burn rate, cache hit ratios, and per-key costs across multiple providers.
* **Vendor lock-in:** Switching between providers (e.g., OpenAI, Gemini, local models) requires changing SDKs, request formats, and application code.

## Solution

Build an OpenAI-compatible **LLM Gateway & Observability Proxy** that sits between client applications and upstream LLM providers. Developers point any standard OpenAI SDK at the gateway using a virtual API key and logical model alias (e.g., `fast`, `smart`). The gateway handles zero-buffering SSE streaming, atomic estimate-and-reconcile token/USD rate limiting via Redis Lua scripts, exact-match prompt caching, automatic multi-provider failover with circuit breaking, and full OpenTelemetry observability (Prometheus, Grafana, and Jaeger) booted via a single Docker Compose stack—paired with a minimal Next.js Admin UI for key and policy management.

## User Stories

1. As an application developer, I want to point the official OpenAI SDK at the gateway by changing only `baseURL` and `apiKey`, so that I can adopt the gateway without rewriting my application code.
2. As an application developer, I want to authenticate requests using a virtual API key issued by the gateway, so that my real upstream provider keys (OpenAI, Gemini) are never exposed to client services.
3. As an application developer, I want to send both non-streaming and streaming (`stream: true`) chat completion requests, so that my users receive real-time token output.
4. As an application developer, I want streamed responses to pass through the gateway without full-response buffering, so that Time-to-First-Token (TTFT) overhead remains minimal.
5. As an application developer, I want to request logical model aliases (such as `fast` or `smart`) instead of hardcoded provider model names, so that routing policies can change without redeploying my app.
6. As a platform admin, I want to create, view, and revoke virtual API keys through an Admin UI, so that I can control which services or users have access to LLM resources.
7. As a platform admin, I want to configure per-key RPM (requests per minute), TPM (tokens per minute), and USD spend budgets, so that a single buggy client cannot drain our provider balance.
8. As a platform admin, I want the gateway to reject requests with `429 Too Many Requests` and a `Retry-After` header when a key exceeds its RPM, TPM, or USD budget, so that clients can back off cleanly.
9. As a platform admin, I want the gateway to estimate token consumption upfront before forwarding a request and reconcile the actual token count after the response finishes, so that concurrent streaming requests cannot bypass token or dollar budgets.
10. As a platform admin, I want rate-limit checks and token reservations to execute atomically under high concurrency, so that parallel bursts do not cause race conditions or budget overruns.
11. As a platform admin, I want exact-match deterministic prompts (e.g., `temperature: 0` or cacheable requests) to be served from a Redis cache, so that repeated queries return in milliseconds at zero provider cost.
12. As an application developer, I want cached responses to include a response header indicating a cache hit or miss, so that I can verify caching behavior during debugging.
13. As a platform admin, I want to define ordered provider fallback chains per model alias (e.g., OpenAI → Gemini → Mock/Ollama), so that upstream outages do not break my application.
14. As an application developer, I want the gateway to automatically retry on the next fallback provider when the primary provider returns a `429`, `5xx`, or exceeds a configurable TTFT timeout, so that my users experience uninterrupted service.
15. As a platform admin, I want a circuit breaker to temporarily trip and bypass an unhealthy provider when its error rate crosses a threshold, so that the gateway stops wasting latency on a downed upstream.
16. As a platform admin, I want tripped circuit breakers to automatically enter a half-open probe state after a cooldown period, so that traffic resumes automatically once the provider recovers.
17. As a platform admin, I want every request's metadata (virtual key, model alias, resolved provider, input/output tokens, estimated USD cost, TTFT, total latency, status, cache hit, fallback count) persisted asynchronously to PostgreSQL, so that request latency is not blocked by database writes.
18. As an SRE/DevOps engineer, I want every gateway request instrumented with OpenTelemetry distributed traces covering auth, cache lookup, rate-limit check, upstream call, and fallback hops, so that I can pinpoint latency bottlenecks in Jaeger.
19. As an SRE/DevOps engineer, I want Prometheus metrics exposed for TTFT histograms, end-to-end p95/p99 latency, token burn rate, USD spend rate, error rates by provider, circuit breaker state, and cache hit ratio, so that I can monitor system health in real time.
20. As an SRE/DevOps engineer, I want a pre-provisioned Grafana dashboard that boots automatically with Docker Compose, so that I can inspect live gateway telemetry immediately without manual dashboard setup.
21. As a developer evaluating the project, I want a local Mock LLM Upstream Server included in Docker Compose that simulates configurable TTFT, SSE token streaming, and forced `429`/`500` errors via headers, so that I can test failover and run load benchmarks locally at zero cost.
22. As a developer evaluating the project, I want an automated `k6` load-testing suite that measures gateway overhead, concurrent streaming stability, and rate-limit accuracy, so that I can verify performance claims with reproducible numbers.
23. As a platform admin, I want a minimal Next.js Admin UI to manage virtual API keys, inspect configured routing/fallback policies, and jump directly to the live Grafana dashboard, so that day-to-day administration requires no raw SQL or CLI commands.

## Implementation Decisions

* **Core Gateway Service:** Built in TypeScript using **Hono** (running on Node.js or Bun) to leverage native Web Streams (`TransformStream`) for zero-buffering SSE passthrough and low per-request overhead.
* **API Contract:** Exposes an OpenAI-compatible `POST /v1/chat/completions` endpoint, a `/health` endpoint, a `/metrics` Prometheus scrape endpoint, and a small authenticated Admin REST API for managing virtual keys and routing policies.
* **Provider Adapter Layer:** Encapsulates upstream differences (OpenAI, Gemini, Mock LLM) behind a unified internal adapter interface that normalizes request payloads, forces `stream_options: { include_usage: true }` where supported, and normalizes SSE chunks and usage metadata back into OpenAI format.
* **Estimate-and-Reconcile Rate Limiter:** Implemented in **Redis** using atomic **Lua scripts**. On admission, the gateway estimates prompt tokens plus `max_tokens` (or a default ceiling) and atomically checks/reserves against RPM, TPM, and USD budget buckets. Once the upstream response (or final SSE chunk) delivers actual usage, an asynchronous reconciliation call adjusts the Redis buckets to refund unused reserved tokens/dollars.
* **Exact-Match Caching:** Uses **Redis** keyed by a normalized hash of model alias, messages, and generation parameters for eligible requests (e.g., non-streaming or replayable streams when `temperature === 0`), with configurable TTL and an `X-Gateway-Cache: HIT | MISS` response header.
* **Failover & Circuit Breaker Module:** Maintains per-provider circuit state (Closed, Open, Half-Open) using rolling error/timeout counters. Failover triggers on `429`, `5xx`, network errors, or TTFT timeout *before* the first byte is streamed to the client.
* **Persistence & Async Logging:** Uses **PostgreSQL** with **Drizzle ORM** for virtual API keys (stored as salted hashes with prefix display), routing/fallback policies, and an append-only `request_logs` table. Usage logs are flushed asynchronously after the response stream closes so DB writes never block the hot path.
* **Observability Stack:** Instrumented with the **OpenTelemetry SDK** using GenAI semantic conventions (`gen_ai.system`, `gen_ai.request.model`, `gen_ai.usage.input_tokens`, `gen_ai.usage.output_tokens`, plus custom TTFT histograms). Exports traces via OTLP to **Jaeger** and metrics to **Prometheus**, visualized in a pre-provisioned **Grafana** dashboard.
* **Local Infrastructure:** Single Docker Compose stack orchestrating the Gateway, PostgreSQL, Redis, Mock LLM Upstream Server, Prometheus, Grafana, and Jaeger.
* **Admin UI:** Minimal Next.js app focused strictly on virtual key CRUD, budget/policy configuration, and linking/embedding the Grafana observability view (avoiding redundant custom charting).

## Testing Decisions

* **What makes a good test:** Tests assert strictly on external, observable behavior—HTTP status codes, response headers (`X-Gateway-Cache`, `Retry-After`), SSE chunk integrity, persisted PostgreSQL log rows, Redis budget enforcement under concurrency, and exported Prometheus/OTel telemetry—never on internal helper functions or private class state.
* **Primary Test Seam (HTTP Gateway + Real Infra + Mock Upstream):** Integration tests run against the live Hono gateway connected to Dockerized PostgreSQL and Redis, with the Mock LLM Upstream Server simulating normal streams, slow TTFT, and `429`/`500` failures via request headers.
* **Modules/Behaviors Tested:**
* Auth & Virtual Key lifecycle (valid key, revoked key, invalid key).
* Concurrent rate limiting & budget reconciliation (firing 50+ parallel requests against a tight TPM/USD budget to verify atomic Lua behavior and accurate post-stream refunds).
* Zero-buffering SSE streaming passthrough (verifying chunk order, TTFT measurement, and clean client disconnect handling).
* Exact-match caching (verifying `MISS` then `HIT` with zero upstream calls on the second request).
* Provider failover & circuit breaker transitions (verifying automatic fallback on `429`/`500`/TTFT timeout, circuit opening after threshold, and half-open recovery).
* Observability output (scraping `/metrics` and asserting TTFT, token counters, and fallback counters increment accurately).
* Load & performance verification (`k6` suite asserting gateway overhead stays under ~10ms and zero dropped SSE chunks under concurrent load).


* **Prior Art:** Greenfield repository; no existing test suite. Integration tests and `k6` load scripts establish the baseline testing pattern.

## Out of Scope

* Semantic (vector/embedding-based) prompt caching.
* Non-chat OpenAI endpoints (embeddings, image generation, audio/whisper, fine-tuning, assistants API).
* Mid-stream failover after the first SSE token has already been sent to the client.
* Multi-tenant billing, Stripe/Polar payment integration, or self-serve public user signups.
* Complex custom analytics charts inside the Next.js Admin UI (Grafana is the source of truth for observability).
* Kubernetes Helm charts or multi-region active-active Redis replication (local Docker Compose + single-region deployment is the target).

## Further Notes

* **3-Week Delivery Cadence:**
* *Week 1:* Docker Compose infra, Mock LLM server, Hono proxy with OpenAI-compatible SSE streaming, and virtual key auth.
* *Week 2:* Redis Lua estimate-and-reconcile rate limiter, exact-match caching, and provider failover + circuit breaker.
* *Week 3:* OpenTelemetry tracing, pre-provisioned Grafana dashboard, `k6` benchmarks, minimal Next.js Admin UI, and Excalidraw architecture diagram.


* **Agentic Workflow (`t3code`):** Pair this spec with Context7 MCP (for up-to-date OpenTelemetry, Hono, and Drizzle docs) and PostgreSQL MCP (for live schema/log verification).

---
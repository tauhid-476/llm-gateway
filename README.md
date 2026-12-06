# LLM Gateway

OpenAI-compatible LLM Gateway & Observability Proxy built with TypeScript, Node.js 22+, Hono, PostgreSQL, and Redis, paired with a Next.js + shadcn/ui Admin Console.

## Prerequisites

- Node.js 22+
- `pnpm`
- Docker & Docker Compose

## Quick Start

1. Install workspace dependencies:

   ```bash
   pnpm install
   ```

2. Boot the full Docker Compose stack (PostgreSQL, Redis, Mock LLM, Hono Gateway, Next.js Admin UI, Jaeger, Prometheus, and Grafana):

   ```bash
   docker compose up -d --build --wait
   ```

3. Verify service health and observability endpoints:

   ```bash
   curl http://localhost:8080/health
   curl http://localhost:8080/metrics
   ```

   - **Admin Console (Next.js UI):** http://localhost:3000 (sign in with `ADMIN_API_KEY`, default `gw-admin-dev-secret`)
   - **Jaeger UI (Distributed Traces):** http://localhost:16686
   - **Prometheus UI (Metrics & Targets):** http://localhost:9090
   - **Grafana UI (Pre-provisioned Gateway Dashboard):** http://localhost:3001 (`admin` / `admin`)

4. Create a virtual key via the Admin UI or Admin REST API, then send a chat completion request:

   ```bash
   curl http://localhost:8080/admin/keys \
     -H "Authorization: Bearer ${ADMIN_API_KEY:-gw-admin-dev-secret}" \
     -H "Content-Type: application/json" \
     -d '{"name":"dev-key","rpmLimit":60,"usdBudgetLimit":"5.00"}'

   curl http://localhost:8080/v1/chat/completions \
     -H "Authorization: Bearer <virtual-key>" \
     -H "Content-Type: application/json" \
     -d '{
       "model": "fast",
       "messages": [{"role": "user", "content": "Hello gateway!"}]
     }'
   ```

## Admin REST API

All `/admin/*` endpoints require `ADMIN_API_KEY` via `Authorization: Bearer <key>` (or `x-admin-api-key` / `x-admin-key`) and fail closed with `401 Unauthorized` when missing, invalid, or unconfigured:

- `GET /admin/session` — validate admin credentials
- `GET /admin/keys`, `POST /admin/keys`, `GET /admin/keys/:id`, `PATCH /admin/keys/:id`, `POST /admin/keys/:id/revoke`, `DELETE /admin/keys/:id` — virtual key lifecycle & RPM/TPM/USD budgets (raw keys returned once on creation)
- `GET /admin/policies`, `POST /admin/policies`, `GET /admin/policies/:alias`, `PATCH /admin/policies/:alias`, `PUT /admin/policies/:alias`, `DELETE /admin/policies/:alias` — model alias routing & ordered fallback chains
- `GET /admin/providers`, `POST /admin/providers/:provider/reset` — upstream provider configuration & circuit breaker controls

## Mock LLM Simulation Headers

The local Mock LLM Upstream Server (`http://localhost:4000`) supports header-driven simulation:

- `x-mock-stream: true | false` — force SSE streaming or JSON response
- `x-mock-ttft-ms: <ms>` — delay before returning JSON or emitting the first SSE chunk
- `x-mock-chunk-delay-ms: <ms>` — delay between SSE token chunks (default `5`)
- `x-mock-status: 429 | 500 | ...` — force an OpenAI-formatted error response
- `x-mock-retry-after: <seconds>` — set `Retry-After` header on forced `429` responses
- `x-mock-response: <text>` — override assistant completion text

## Load Testing (k6)

Run the automated `k6` load-testing suite against the running Docker Compose stack:

```bash
pnpm test:load
```

The runner checks `/health` and `/admin/session`, uses a local `k6` binary if installed (or falls back automatically to `grafana/k6:latest` attached to the Compose network), provisions isolated virtual keys per scenario via `POST /admin/keys`, revokes them in `teardown()`, and asserts thresholds across three suites:

- `latency` (`tests/load/latency-overhead.js`): measures paired non-streaming passthrough (`X-Gateway-Cache: MISS`) vs direct Mock LLM requests at sustained concurrency and asserts `p(50) < 10ms` and `p(95) < 10ms` gateway overhead.
- `sse` (`tests/load/sse-streaming.js`): opens 25 concurrent VUs streaming SSE completions (`625` streams / `15,625` expected content chunks) and asserts zero dropped/corrupted chunks, exact token reconstruction, `[DONE]` termination, and `p(95)` TTFT.
- `rate-limits` (`tests/load/rate-limits.js`): bursts concurrent requests against dedicated RPM (`20`), TPM (`200`), and USD (`$0.010000`) keys and asserts exact `200`/`429` counts, `Retry-After` headers, and OpenAI error codes (`rpm_limit_exceeded`, `tpm_limit_exceeded`, `usd_budget_exceeded`).

Run a single suite with:

```bash
pnpm test:load -- latency
pnpm test:load -- sse
pnpm test:load -- rate-limits
```

## Scripts

- `pnpm build` — compile TypeScript packages and Next.js Admin UI
- `pnpm typecheck` — run TypeScript type checks across apps and integration tests
- `pnpm test` — run unit and integration tests against the live Docker Compose stack
- `pnpm test:load` — run the automated `k6` load-testing suite (`latency`, `sse`, `rate-limits`)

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

## Scripts

- `pnpm build` — compile TypeScript packages and Next.js Admin UI
- `pnpm typecheck` — run TypeScript type checks across apps and integration tests
- `pnpm test` — run integration tests against the live Docker Compose stack

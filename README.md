# LLM Gateway

OpenAI-compatible LLM Gateway & Observability Proxy built with TypeScript, Node.js 22+, Hono, PostgreSQL, and Redis.

## Prerequisites

- Node.js 22+
- `pnpm`
- Docker & Docker Compose

## Quick Start

1. Install workspace dependencies:

   ```bash
   pnpm install
   ```

2. Boot the full Docker Compose stack (PostgreSQL, Redis, Mock LLM, and Hono Gateway):

   ```bash
   docker compose up -d --build --wait
   ```

3. Verify service health:

   ```bash
   curl http://localhost:8080/health
   ```

4. Send a non-streaming chat completion request:

   ```bash
   curl http://localhost:8080/v1/chat/completions \
     -H "Content-Type: application/json" \
     -d '{
       "model": "gpt-4o-mini",
       "messages": [{"role": "user", "content": "Hello gateway!"}]
     }'
   ```

## Mock LLM Simulation Headers

The local Mock LLM Upstream Server (`http://localhost:4000`) supports header-driven simulation:

- `x-mock-stream: true | false` — force SSE streaming or JSON response
- `x-mock-ttft-ms: <ms>` — delay before returning JSON or emitting the first SSE chunk
- `x-mock-chunk-delay-ms: <ms>` — delay between SSE token chunks (default `5`)
- `x-mock-status: 429 | 500 | ...` — force an OpenAI-formatted error response
- `x-mock-retry-after: <seconds>` — set `Retry-After` header on forced `429` responses
- `x-mock-response: <text>` — override assistant completion text

## Scripts

- `pnpm build` — compile TypeScript packages
- `pnpm typecheck` — run TypeScript type checks across apps and integration tests
- `pnpm test` — run integration tests against the live Docker Compose stack

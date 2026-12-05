# 01: Walking Skeleton — Docker Compose Stack, Mock LLM Server & Non-Streaming Chat Proxy

**What to build:** Bootstrap the TypeScript workspace on Node.js 22+ with `pnpm`, a Docker Compose stack running PostgreSQL, Redis, a local Mock LLM Upstream Server, and the Hono gateway service. Expose `GET /health` verifying connectivity to PostgreSQL and Redis, and `POST /v1/chat/completions` for non-streaming requests proxied to the Mock LLM Upstream Server, verified by an automated integration test hitting the live server.

**Blocked by:** None (can start immediately)

**Status:** ready-for-human

- [x] Workspace uses Node.js 22+, TypeScript, and `pnpm`, with an integration test runner configured.
- [x] Single `docker compose up` boots PostgreSQL, Redis, the Mock LLM Upstream Server, and the Hono gateway with working health checks.
- [x] Mock LLM Upstream Server handles OpenAI-compatible chat completion requests and supports header-driven simulation of SSE streaming, configurable TTFT delay, and forced `429`/`500` responses.
- [x] `GET /health` returns `200 OK` when PostgreSQL and Redis are reachable and non-`200` when a required dependency is unreachable.
- [x] Non-streaming `POST /v1/chat/completions` proxies the request to the Mock LLM Upstream Server and returns a valid OpenAI-compatible JSON completion response.
- [x] Integration test runs against the live Hono HTTP server backed by real Dockerized PostgreSQL, Redis, and Mock LLM Upstream Server.

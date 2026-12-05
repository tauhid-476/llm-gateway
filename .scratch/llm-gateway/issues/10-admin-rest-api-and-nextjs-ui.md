# 10: Authenticated Admin REST API & Minimal Next.js Admin UI

**What to build:** Provide an authenticated Admin REST API protected by the static `ADMIN_API_KEY` environment secret and a minimal Next.js Admin UI for creating, viewing, and revoking virtual API keys, configuring per-key RPM/TPM/USD budgets, inspecting routing/fallback policies, and opening the live Grafana dashboard.

**Blocked by:** 02: Virtual API Key Auth & Logical Model Alias Routing, 05: Estimate-and-Reconcile Atomic Redis Rate Limiter (RPM, TPM, USD), 07: Multi-Provider Failover & Per-Provider Circuit Breaker, 08: Async PostgreSQL Request & Usage Logging

**Status:** ready-for-agent

- [ ] Admin REST API rejects missing or invalid `ADMIN_API_KEY` credentials with `401 Unauthorized`.
- [ ] Admin API supports creating virtual keys (returning the raw key once on creation while storing only the salted hash and prefix), listing keys with masked prefixes and budgets, updating RPM/TPM/USD budgets, revoking keys, and viewing/updating model alias routing/fallback policies.
- [ ] Minimal Next.js Admin UI authenticates via `ADMIN_API_KEY`, supports day-to-day virtual key and budget/policy management without raw SQL or CLI commands, and links/embeds the live Grafana observability dashboard (no redundant custom analytics charts).
- [ ] Integration tests verify Admin API `401` enforcement, virtual key creation/revocation (confirming revoked keys immediately fail `/v1/chat/completions`), and budget/policy persistence.

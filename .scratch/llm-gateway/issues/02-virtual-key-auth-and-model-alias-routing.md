# 02: Virtual API Key Auth & Logical Model Alias Routing

**What to build:** Secure `POST /v1/chat/completions` with virtual API keys persisted in PostgreSQL via Drizzle ORM and resolve logical model aliases (such as `fast` and `smart`) to configured upstream targets so application developers can point the official OpenAI SDK at the gateway by changing only `baseURL` and `apiKey`.

**Blocked by:** 01: Walking Skeleton — Docker Compose Stack, Mock LLM Server & Non-Streaming Chat Proxy

**Status:** ready-for-human

- [x] PostgreSQL schema managed with Drizzle ORM stores virtual API keys (salted hash, non-secret prefix, and active/revoked status) and model alias routing policies.
- [x] Requests missing an `Authorization: Bearer <virtual-key>` header, or presenting an invalid or revoked key, are rejected with `401 Unauthorized`.
- [x] Valid virtual keys authenticate requests without ever exposing real upstream provider keys in responses, headers, or error payloads.
- [x] Requests targeting a logical model alias (e.g., `fast`, `smart`) resolve to the configured upstream provider/model; unknown aliases return an explicit OpenAI-formatted `400`/`404` error.
- [x] Integration test using the official OpenAI SDK (`baseURL` + virtual `apiKey`) succeeds end-to-end for valid keys and fails cleanly for invalid/revoked keys.

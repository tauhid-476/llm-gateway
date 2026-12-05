# 04: OpenAI & Gemini Upstream Provider Adapters

**What to build:** Encapsulate upstream provider differences behind a unified internal adapter contract supporting OpenAI, Google Gemini, and the Mock LLM Upstream Server, normalizing non-streaming payloads, SSE chunks, and token usage metadata back into standard OpenAI chat completion format.

**Blocked by:** 03: Zero-Buffering SSE Streaming Passthrough

**Status:** ready-for-agent

- [ ] Unified provider adapter contract decouples gateway routing from provider-specific request payloads, auth headers, and streaming/non-streaming response shapes.
- [ ] OpenAI adapter forwards OpenAI-compatible payloads, enables usage reporting on streams, and preserves standard OpenAI response and SSE chunk shapes.
- [ ] Gemini adapter translates OpenAI chat messages and generation parameters into Gemini's API format and normalizes Gemini non-streaming responses, SSE chunks, and usage metadata back into OpenAI format.
- [ ] Both adapters surface upstream `429`, `5xx`, network failures, and timeouts in a consistent error shape for failover and circuit breaking.
- [ ] Integration tests against local HTTP fake endpoints verify request translation and OpenAI-formatted response/SSE normalization for both OpenAI and Gemini adapters.

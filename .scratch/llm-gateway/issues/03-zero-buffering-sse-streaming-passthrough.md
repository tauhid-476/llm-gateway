# 03: Zero-Buffering SSE Streaming Passthrough

**What to build:** Support `stream: true` on `POST /v1/chat/completions` using Web `TransformStream` so upstream SSE token chunks pass through to the client immediately without full-response buffering, while measuring Time-to-First-Token (TTFT) and capturing final token usage.

**Blocked by:** 02: Virtual API Key Auth & Logical Model Alias Routing

**Status:** ready-for-agent

- [ ] Streaming `POST /v1/chat/completions` (`stream: true`) returns `Content-Type: text/event-stream` and forwards SSE `data:` chunks incrementally before the upstream stream completes.
- [ ] Gateway injects `stream_options: { include_usage: true }` on upstream streaming requests where supported so usage totals arrive in the terminal chunk.
- [ ] TTFT (elapsed time from upstream dispatch to first token chunk) and prompt/completion token counts are captured cleanly as the stream finishes.
- [ ] Client disconnects mid-stream abort the upstream stream cleanly without unhandled errors or leaked connections.
- [ ] Integration test verifies chunk ordering, `[DONE]` termination, incremental delivery under Mock LLM chunk delays, TTFT capture, and client disconnect handling.

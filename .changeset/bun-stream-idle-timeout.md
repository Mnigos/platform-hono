---
"@mnigos/platform-hono": patch
---

Fix Bun closing streamed replies that stay silent for longer than `idleTimeout` (255 seconds by default). A returned `ReadableStream`, Node.js `Readable`, `StreamableFile`, or `Response` with a body was cut mid-stream, and the client saw a dropped connection. Only `@Sse()` streams lifted the timeout before. The adapter now lifts it for every streamed reply with `server.timeout(request, 0)` and restores `idleTimeout` when the stream ends. Before, a connection that had served an `@Sse()` stream kept no idle timeout for the rest of its keep-alive life. A slow handler that has not returned a response yet and non-streamed replies keep the idle timeout as before. The `@hono/node-server` path is unchanged.

---
"@mnigos/platform-hono": minor
---

Harden the transport boundary and run body limits before everything else.

- On Node.js, a request target whose path has a raw `\` or a `.`/`..` segment (raw, `%2e`-encoded, or mixed) is rejected with `400 Bad Request`, on the fast path and on `@hono/node-server`. On Bun, a request without a valid absolute URL (malformed `Host` such as `[::1` or `host:99999`, an empty authority as in `http:///a/b`, HTTP/1.0 without `Host`) is rejected with `400`. `Bun.serve` now runs with `development: false`, `reusePort: false`, and a plain `500` error handler.
- New `bun.maxRequestBodySize` option caps request bodies in `Bun.serve` itself. It must be a positive integer (`0` would select Bun's 128 MiB default) and defaults to no cap, so the adapter's `bodyLimit` and `requestSizeLimits` keep answering with Nest's 413. Bun checks it against the declared `Content-Length`, so streamed bodies still rely on `bodyLimit`.
- Body limits and parsers now run in one layer registered when the adapter is created, right after the request layer. Parsers registered with `useBodyParser()` before or after `NestFactory.create()`, and Hono apps mounted before it, now run behind the body limits. When middleware or routes were registered on the adapter before `NestFactory.create()`, the default parsers run after them, so such middleware can still rewrite a request before it is parsed. When it rewrites the `Content-Type`, the parser limit of the new type and `multipartLimits` are enforced before the body is parsed. A `useBodyParser()` limit caps the global or route limit and never raises it. `json`/`application/json`, `text`/`text/plain`, `urlencoded`/`application/x-www-form-urlencoded`, and `raw`/`application/octet-stream` are one parser each, and the app-wide `rawBody: true` also applies to every explicitly registered parser, custom media types included.
- With `return503OnClosing`, requests during shutdown are answered with `503` before body limits and before Hono apps mounted ahead of `NestFactory.create()`.
- When middleware replaces `ctx.req.raw` (also back to an earlier request), the body limits run again for the new request, and its body is parsed again, before a Nest route or Nest middleware runs. Hono handlers and mounted Hono apps do not run through that check.
- A duplicated `Content-Type` is rejected with `400` when the request may carry a body or a body parser runs for it. A `Content-Length` that is not plain decimal digits is no longer trusted, and neither is one on a request the server did not create (a native `Request` passed with Node.js bindings, or one a wrapped `hono.fetch` built around a decompressed body), whose body is counted; a declared length above `Number.MAX_SAFE_INTEGER` is rejected with `413` (also with `bodyLimit: false`), and HTTP/2 request bodies are always counted, `GET`/`HEAD` and declared lengths included. Numeric `useBodyParser()` limits must be finite and non-negative, and string limits that overflow to `Infinity` are rejected.

Behaviour changes:

- A late `app.useBodyParser('json', { limit })` rejects an oversized body with 413 before parsing, instead of the default parser answering 400 for malformed JSON.
- A body parsed before middleware replaced `ctx.req.raw` is dropped and parsed again from the replacement, unless the middleware set `req.body` itself.
- `useBodyParser('text/plain')` now registers the `text` parser, which parses every `text/*` type; `useBodyParser('application/json')` registers the `json` parser (`application/*+json` included).
- On Bun, explicit parsers no longer turn the `GET` fast path off.

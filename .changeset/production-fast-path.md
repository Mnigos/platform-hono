---
"@mnigos/platform-hono": minor
---

Keep the fast paths on with static CORS and `return503OnClosing`, serve bodyless writes on them, and trim per-request work.

- `enableCors()` with static options (an options object whose `origin` is not a callback) compiles them once and runs them in the adapter's request layer, after the security hooks. An `origin` array is still read per request, so origins added to it later are allowed. The headers go into the adapter's header buffer, so plain replies are still built directly and the fast paths stay on. Preflights are answered there too, also for paths without a route, with Nest's `optionsSuccessStatus` (`204 No Content` by default), no `Content-Type` or `Content-Length`, the same default methods, reflected `Access-Control-Request-Headers` and merged `Vary` as before. `Vary: Origin` stays on the response when a route sets its own `Vary` later. A CORS delegate or an origin callback still registers the CORS middleware at the point `enableCors()` is called, and so does a second `enableCors()` call.
- With `return503OnClosing`, the request layer answers the shutdown `503`, after the security hooks and static CORS, so the fast paths stay on and the `503` carries both sets of headers. On Node.js the fast path writes it directly, and HTTP/2 responses get no `Connection: close`.
- The Node.js and Bun fast paths also serve `GET` requests with a `Content-Type`, and `POST`, `PUT`, `PATCH`, `DELETE` and `QUERY` requests without a body (no `Content-Length` or `Transfer-Encoding` on Node.js, no body stream on Bun) and without a `Content-Type`. A bodyless request with a `Content-Type` stays on the Hono path, where the body parsers give it `{}` or `''`. On Node.js, requests with a body stay on `@hono/node-server`, which reads and drains them.
- On Node.js, replies without a body (such as a preflight) and replies with repeated headers (several `Set-Cookie` values) are now written directly when a startup probe finds the same output as the installed `@hono/node-server`, instead of through its listener, which added a second `close` listener per request.
- `req.headers` is built from Node's raw headers (while the request's Fetch `Headers` have not been created, so in-place edits by middleware still show) or Bun's header object instead of a Fetch `Headers` copy, with the same keys, order and values as `Object.fromEntries(ctx.req.raw.headers)`. Routes without params skip `ctx.req.param()`. Fast path requests get `req.on`, `req.socket` and `ctx.getHeaders()` from their prototypes instead of per-request properties and closures.

Behaviour changes:

- Static `enableCors()` now runs ahead of `app.use()` middleware, `hono.use()` middleware and Hono apps mounted before it, so `413`, `404` and shutdown `503` responses carry CORS headers, and so do `400` responses produced once a Hono context exists (not the server's own transport-level `400`s for malformed requests), and a preflight is answered before such middleware runs (its `Vary` no longer reaches the preflight).
- Fast path requests' `req.on` and `ctx.getHeaders` are inherited, so `Object.keys()` of the request and context no longer lists them.

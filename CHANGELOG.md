# @mnigos/platform-hono

## 0.6.1

### Patch Changes

- 677bbe1: Fix Bun closing streamed replies that stay silent for longer than `idleTimeout` (255 seconds by default). A returned `ReadableStream`, Node.js `Readable`, `StreamableFile`, or `Response` with a body was cut mid-stream, and the client saw a dropped connection. Only `@Sse()` streams lifted the timeout before. The adapter now lifts it for every streamed reply with `server.timeout(request, 0)` and restores `idleTimeout` when the stream ends. Before, a connection that had served an `@Sse()` stream kept no idle timeout for the rest of its keep-alive life. A slow handler that has not returned a response yet and non-streamed replies keep the idle timeout as before. The `@hono/node-server` path is unchanged.

## 0.6.0

### Minor Changes

- 69a656d: Keep the fast paths on with static CORS and `return503OnClosing`, serve bodyless writes on them, and trim per-request work.

  - `enableCors()` with static options (an options object whose `origin` is not a callback) compiles them once and runs them in the adapter's request layer, after the security hooks. An `origin` array is still read per request, so origins added to it later are allowed. The headers go into the adapter's header buffer, so plain replies are still built directly and the fast paths stay on. Preflights are answered there too, also for paths without a route, with Nest's `optionsSuccessStatus` (`204 No Content` by default), no `Content-Type` or `Content-Length`, the same default methods, reflected `Access-Control-Request-Headers` and merged `Vary` as before. `Vary: Origin` stays on the response when a route sets its own `Vary` later. A CORS delegate or an origin callback still registers the CORS middleware at the point `enableCors()` is called, and so does a second `enableCors()` call. A static preflight is answered before the body limits, so a body sent with it is neither read nor limited.
  - With `return503OnClosing`, the request layer answers the shutdown `503`, after the security hooks and static CORS, so the fast paths stay on and the `503` carries both sets of headers. As before, it is sent before the body limits. On Node.js the fast path writes it directly, and HTTP/2 responses get no `Connection: close`.
  - The Node.js and Bun fast paths also serve `GET` requests with a `Content-Type`, and `POST`, `PUT`, `PATCH`, `DELETE` and `QUERY` requests without a body (no `Content-Length` or `Transfer-Encoding` on Node.js, no body stream on Bun) and without a `Content-Type`. A bodyless request with a `Content-Type` stays on the Hono path, where the body parsers give it `{}` or `''`. On Node.js, requests with a body, also one a wrapper put on `incoming.rawBody`, stay on `@hono/node-server`, which reads and drains them.
  - On Node.js, replies without a body (such as a preflight) and replies with repeated headers (several `Set-Cookie` values) are now written directly when a startup probe finds the same output as the installed `@hono/node-server`, instead of through its listener, which added a second `close` listener per request.
  - `req.headers` is built from Node's raw headers (while the request's Fetch `Headers` have not been created, so in-place edits by middleware still show) or Bun's header object instead of a Fetch `Headers` copy, with the same keys, order and values as `Object.fromEntries(ctx.req.raw.headers)`. Routes without params skip `ctx.req.param()`. Fast path requests get `req.on`, `req.socket` and `ctx.getHeaders()` from their prototypes instead of per-request properties and closures.

  Behaviour changes:

  - Static `enableCors()` now runs ahead of `app.use()` middleware, `hono.use()` middleware and Hono apps mounted before it, so `413`, `404` and shutdown `503` responses carry CORS headers, and so do `400` responses produced once a Hono context exists (not the server's own transport-level `400`s for malformed requests), and a preflight is answered before such middleware runs (its `Vary` no longer reaches the preflight).
  - Fast path requests' `req.on` and `ctx.getHeaders` are inherited, so `Object.keys()` of the request and context no longer lists them.

- a8e64be: Keep security headers on every reply, merge CORS `Vary`, and contain static files.

  - Security hook headers (`useSecurityHeaders()`, `enableCsrfProtection()`) and headers set with `setHeader()`/`appendHeader()` now reach replies that bypass Nest's `reply()`: mounted Hono apps (`ctx.text()`, `ctx.json()`), Hono handlers returning a native `Response`, `Response.redirect()` and `fetch()` responses (copied when their headers are immutable), and the `return503OnClosing` `503`. Headers a reply sets itself win, `Vary` tokens are merged, and cookies are added to the reply's own, also when `ctx.header()` ran or `ctx.res` was read before a raw Hono handler or `hono.onError` returned a native `Response` (Hono's `res` setter would drop or overwrite them). A hook that rejects the request leaves its headers in Hono's store, so a raw `hono.onError` sees them. `ctx.res = undefined` still stores the next response as it is and drops headers buffered before it. A reply sent before the reset is forgotten, so an empty reply after it uses its own status, and the earlier reply's stream is cancelled.
  - Headers set through the adapter keep their order with `ctx.header()`: a handler's `ctx.header()` overrides an earlier `@Header()`, and `removeHeader()` from a security hook only removes what was set before it. Plain JSON and string replies with security hooks are still built directly, and several `Set-Cookie` values (with `Expires=`) stay separate headers.
  - Nest exceptions (400, 404, 500, …) no longer log "Content-Type doesn't match Reply body" or create Hono's response to check the type. The warning, and the switch to `application/json`, now only happen for an explicit non-JSON `Content-Type`, decided by the reply's status (then an earlier `status()`, then the body's `statusCode`), so a custom error body without `statusCode` is covered too.
  - CORS keeps `Vary` tokens already on the response (preflights no longer overwrite `Vary: Accept-Encoding`), lists each token once, and adds `Vary: Origin` whenever the allowed origin depends on the request, also when an origin callback or delegate denies it. A constant `origin: false` adds nothing. A continued preflight (`preflightContinue`) keeps `Origin` and `Access-Control-Request-Headers` in `Vary` when the next handler sets its own.
  - `useStaticAssets()` checks each file before serving it: a path, directory index file, or precompressed `.br`/`.zst`/`.gz` sidecar that resolves outside the root, also through a symlink, is not served. Every sidecar of an accepted encoding is checked, for the types `serveStatic()` compresses, and `rewriteRequestPath` runs once per request, so the check and the read resolve the same file; an empty `path` uses the request path, as in `serveStatic()`. A symlinked root that is pointed at another directory (`/app/current` after a deploy) is followed without a restart: the root is resolved once per request, so from the first request on a link back to the previous release is not served. New `dotfiles` option (`'ignore'` by default, `'deny'` for `403`, `'allow'`) for the request path, a configured `path`, and the `index` file; only a leading `.well-known` segment is exempt.
  - `trustProxy` parses `Forwarded` values as quoted strings (commas and semicolons inside quotes no longer split them) and no longer skips empty hop entries: an empty or malformed entry at the selected hop rejects the header: the next configured header is tried, then the direct connection. Quotes count only in `Forwarded`, and only when each one is closed, so a client that sends a lone `"` cannot hide the entries its proxy appends. Proxy headers are read from Node's parsed headers.
  - The adapter's `getRequestHostname()` no longer throws for a malformed `Host` and ignores a `Host` with userinfo, a path, a query, a fragment, whitespace, or a comma, using the request URL's host name instead.
  - A reply without a body from a mounted Hono route (`ctx.redirect()`, `Response.redirect()`, `204`, `304`) keeps its status and headers behind `app.use()` middleware, instead of turning into an empty `200`.
  - `requestSizeLimits` and `skipBodyParserFor` are normalized once per configured array instead of on every request (again when the array or one of its paths changes in place), and an unread stream reply that a later reply replaced is cancelled, which removes its client-disconnect listeners. So is one that middleware replaced with `ctx.res = new Response(...)`, unless the new response reuses its body.
  - `setHeader()`/`appendHeader()` after the response was finalized (middleware after `await next()`) write to a copy of it, so a `Response` shared between requests never keeps them, and `Response.redirect()` no longer fails with `immutable`. Once the body is being sent, such a late write (a timer, a callback nothing awaited) is ignored instead of throwing. An invalid header name or value throws where it is written, so Nest's exception filters answer it with the security headers and CORS.

  Behaviour changes:

  - `setHeader()`/`appendHeader()` reject control characters in a value (other than a tab), which Node.js would refuse to send.
  - Dotfiles are no longer served by `useStaticAssets()` unless `dotfiles: 'allow'` is set (a leading `/.well-known/` excepted, not dotfiles inside it).
  - Headers set with `ctx.header()` before a native `Response` is assigned to `ctx.res` are now defaults: the response's own header of the same name wins, where Hono let the context's overwrite it.
  - A preflight's `Vary` now includes earlier tokens, and dynamic CORS denials carry `Vary: Origin`.
  - With `trustProxy`, `x-forwarded-for: 203.0.113.9, , 10.0.0.1` with `trustedHops: 2` now resolves to the direct connection instead of `203.0.113.9`.

- b765dcd: Read chunked and unframed request bodies once, and keep the unread `ctx.req.raw` copy lazy while request metadata is read.

  - A body the body limits have to count (chunked, direct `hono.fetch()`, HTTP/2, a declared length that cannot be trusted, or `multipartLimits`) is read once. The parser uses those bytes; before, it read them a second time from a rebuilt stream. `ctx.req.raw` becomes an unread copy of the exact bytes the first time something reads it, also on `skipBodyParserFor` routes and with `bodyParser: false`. The bytes get a buffer of their own whenever the runtime handed out a view of a larger shared buffer, so `req.rawBody.buffer` never exposes other data. A framed body on a skipped route still streams to the handler as it arrives.
  - On Node.js such a body is read from Node's `IncomingMessage` itself while `@hono/node-server` still owns it unread (the request is the one it created for that `IncomingMessage`, its Fetch request was never created, and there is no `rawBody` or stream encoding), instead of through the Fetch request and web stream it builds for that. Any other body, a native, wrapped or already created Fetch request's included, is read once from its Fetch stream. `@hono/node-server` still sends the response, drains the connection, and recovers the body of a request the client aborted after sending it in full.
  - The bytes of a framed body a parser read are kept as well, so when middleware reads `ctx.req.raw` and rewrites its `Content-Type` afterwards, the parser limit of the new type and `multipartLimits` apply to it as they do to a chunked body.
  - On Node.js, requests pipelined on an HTTP/1.x connection behind one that the body limits reject before any middleware runs are dropped: that response says `Connection: close`, so they get no response and never run. A request pipelined behind a body that is still being counted waits until it was. A rejection decided later, such as the parser limit of a `Content-Type` that asynchronous middleware rewrote, does not stop a pipelined request that already reached the app.
  - Middleware that replaces `ctx.req.raw` drops the read bytes along with the parsed body, so the replacement's body is counted and parsed again.
  - Reading request metadata no longer creates the unread copy: Nest's `req.query`, `req.headers` and `req.ip` (also with `trustProxy`), the adapter's `getRequestMethod()`, `getRequestUrl()` and `getRequestHostname()` (which Nest calls for host filters, middleware exclusions and 404s), and static and dynamic CORS read the request it is made from. Reading the body (`ctx.req.raw.json()`, as oRPC does) still creates it, and so do Hono's `ctx.req.url`, `ctx.req.method` and `ctx.req.header()` in your own Hono middleware.
  - On Node.js, a body that goes over its limit (or `multipartLimits`) while it is read no longer stays half read on a kept-alive connection. Over HTTP/1.x the `413` or `400` says `Connection: close`, and the rest of the body is read and thrown away first, so a client that is still sending can finish and read the response: up to 64 MiB more (as `@hono/node-server` does), until 500 ms after the response, after which the request is destroyed (closing the connection under a client still sending would reset it, and the client could lose the response). Over HTTP/2 the request is paused and its stream ends after the response. A declared `Content-Length` over the limit is refused at once, on Node's `IncomingMessage` itself. Over HTTP/1.x its body is drained the same way, so a `fetch()` upload over the limit gets its `413` instead of `EPIPE` or `ECONNRESET`. A declared length above 64 MiB, or one over HTTP/2, is left unread, and the request is destroyed after the response. Rejecting a cloned request does not wait for the clone, so its `413` is sent also when nothing reads the clone. Rejecting a request that middleware put in place of the server's, or a native `Request` passed with Node.js bindings, leaves the connection alone.
  - A request that middleware replaced computes `req.query` and, with `trustProxy`, `req.ip` again from the replacement; values middleware assigned stay. Edits middleware made to the `req.headers` object also stay when the unread copy is created. Dynamic CORS guards the request metadata before its delegate runs and removes the guard before the next handler, so later middleware keeps its own `ctx.req.header()`. Headers edited in place on `ctx.req.raw.headers` (such as `Origin` or `Host`) are read by CORS and `getRequestHostname()`. A buffered body is replayed again when middleware only locked the unread copy's body with a reader.
  - The `413` message of a `useBodyParser()` limit states the counted size of a body already read, or the length the server framed it by, and `unknown` otherwise. It no longer repeats a `Content-Length` that middleware rewrote.
  - A `HEAD` request answered by a `GET` handler no longer hangs on Node.js when the handler keeps an unread `response.clone()`.
  - JSON and text bodies are still decoded with `TextDecoder`, so JSON with a UTF-8 BOM parses, sent framed or chunked.

- c533b78: Harden the transport boundary and run body limits before middleware, routes, and mounted Hono apps.

  - On Node.js, a request target whose path has a raw `\` or a `.`/`..` segment (raw, `%2e`-encoded, or mixed) is rejected with `400 Bad Request`, on the fast path and on `@hono/node-server`. On Bun, a request without a valid absolute URL (malformed `Host` such as `[::1` or `host:99999`, an empty authority as in `http:///a/b`, HTTP/1.0 without `Host`) is rejected with `400`. `Bun.serve` now runs with `development: false`, `reusePort: false`, and a plain `500` error handler.
  - New `bun.maxRequestBodySize` option caps request bodies in `Bun.serve` itself. It must be a positive integer (`0` would select Bun's 128 MiB default) and defaults to no cap, so the adapter's `bodyLimit` and `requestSizeLimits` keep answering with Nest's 413. Bun checks it against the declared `Content-Length`, so streamed bodies still rely on `bodyLimit`; Bun 1.4 also answers a chunked body above it with its own 413.
  - Body limits and parsers now run in one layer registered when the adapter is created, right after the request layer. Parsers registered with `useBodyParser()` before or after `NestFactory.create()`, and Hono apps mounted before it, now run behind the body limits. When middleware or routes were registered on the adapter before `NestFactory.create()`, the default parsers run after them, so such middleware can still rewrite a request before it is parsed. When it rewrites the `Content-Type`, the parser limit of the new type and `multipartLimits` are enforced before the body is parsed. A `useBodyParser()` limit caps the global or route limit and never raises it. `json`/`application/json`, `text`/`text/plain`, `urlencoded`/`application/x-www-form-urlencoded`, and `raw`/`application/octet-stream` are one parser each, and the app-wide `rawBody: true` also applies to every explicitly registered parser, custom media types included, also with `bodyParser: false`.
  - Replies of the first layer come before the body limits, such as the rejection of a security hook (`enableCsrfProtection()`) and, with `return503OnClosing`, the `503` during shutdown, which also comes before Hono apps mounted ahead of `NestFactory.create()`.
  - When middleware replaces `ctx.req.raw` (also back to an earlier request), the body limits run again for the new request, and its body is parsed again, before a Nest route or Nest middleware runs. A body Hono cached from the previous request (`ctx.req.json()`, `.text()`) is dropped too. Hono handlers and mounted Hono apps do not run through that check.
  - A duplicated `Content-Type` is rejected with `400` when the request may carry a body or a body parser runs for it, also when the second one is joined inside a quoted parameter of the first. A `Content-Length` that is not plain decimal digits is no longer trusted, and neither is one on a request the server did not create (a native `Request` passed with Node.js bindings, or one a wrapped `hono.fetch` built around a decompressed body), whose body is counted. A body a wrapper put on Node's `incoming.rawBody` is counted as well. Such a request is also parsed and limited by its own `Content-Type`, not the one of the Node.js bindings. Middleware that edits `Content-Length` in place does not change the length the limits trust, on Node.js and on Bun; a declared length above `Number.MAX_SAFE_INTEGER` is rejected with `413` (also with `bodyLimit: false`), and HTTP/2 request bodies are always counted, `GET`/`HEAD` and declared lengths included. Numeric `useBodyParser()` limits must be finite and non-negative, and string limits that overflow to `Infinity` are rejected.

  Behaviour changes:

  - A late `app.useBodyParser('json', { limit })` rejects an oversized body with 413 before parsing, instead of the default parser answering 400 for malformed JSON.
  - A body parsed before middleware replaced `ctx.req.raw` is dropped and parsed again from the replacement, unless the middleware set `req.body` itself.
  - `useBodyParser('text/plain')` now registers the `text` parser, which parses every `text/*` type; `useBodyParser('application/json')` registers the `json` parser (`application/*+json` included).
  - On Bun, explicit parsers no longer turn the `GET` fast path off.

## 0.5.1

### Patch Changes

- 4c6a065: Fix `app.getUrl()` returning an `http://` URL for an HTTPS app on Bun with NestJS 12.3 and later, which made clients that follow it connect to the TLS server over plain HTTP. NestJS 12.3 picks the protocol with `httpServer instanceof tls.Server` instead of reading `httpsOptions`, and the adapter's `Bun.serve` wrapper was not a `tls.Server`. With `httpsOptions`, the wrapper returned by `app.getHttpServer()` now inherits from `tls.Server.prototype`, like Node.js' `https.Server`, so `app.getUrl()` reports `https://` with every supported NestJS version. HTTP servers and the `@hono/node-server` path are unchanged.

  Bun's own `node:https` server is not a `tls.Server`, so with `runtime: 'node'` on Bun, NestJS 12.3 and later still report `http://` for an HTTPS app.

## 0.5.0

### Minor Changes

- 5e01c12: Faster request handling on Node.js and Bun.

  - `GET` requests to Nest routes without Nest middleware, CORS, static assets, or other Hono middleware in front of them take a fast path. On Node.js it skips `@hono/node-server`'s Fetch request/response round trip, on Bun it skips `hono.fetch()`'s middleware chain, and on both it skips Hono's promise plumbing between layers. The fast paths check the installed Hono (and on Node.js `@hono/node-server`) once at startup and turn themselves off when they do not behave as expected, or when the app replaced `hono.fetch` before the server was created; every other request is handled as before.
  - NestJS 12 on Node.js no longer spends most of its time in garbage collection: the adapter's per-request objects are now built so that V8 does not allocate them straight in old space.

  Behaviour changes:

  - On requests the fast path serves, `req.headers`, `req.ip`, and on Node.js `req.socket` (on the Nest request and on `ctx.req`), `ctx.raw`, and `ctx.res` are inherited from adapter-owned prototypes instead of being own properties. Their values are unchanged, `instanceof`, `constructor`, and `for...in` still see them, but `Object.keys()`, object spread, `JSON.stringify()`, `Object.hasOwn()`, and own property descriptors do not, and `Object.getPrototypeOf()` returns the adapter's prototype, which inherits from Hono's `Context` or `HonoRequest` prototype. Requests outside the fast path keep them as own properties, and Hono's own classes are not modified.
  - `GET` requests are no longer run through the body parsers: `req.body` stays `undefined` instead of `{}` (JSON, form) or `''` (text), `req.rawBody` is not set, and a `multipart/form-data` `GET` is no longer rejected with 400. Neither `Bun.serve` nor `@hono/node-server` ever exposes a `GET` request body, so the parsers only ever saw an empty body for these requests, even when one was sent. `HEAD` and all other methods are parsed as before.

## 0.4.0

### Minor Changes

- 7b5caf0: Serve with `Bun.serve` on Bun instead of going through `node:http` compatibility and `@hono/node-server`. The new `runtime` option defaults to `'auto'`, which picks Bun when the `Bun` global exists and `@hono/node-server` otherwise; set `runtime: 'node'` to keep the previous server on Bun.

  On Bun, `app.getHttpServer()` now returns a `Bun.serve` wrapper with `listen()`, `address()`, `close()`, `closeAllConnections()`, and the `listening`, `error`, and `close` events instead of a Node.js `http.Server`. HTTPS maps Nest `httpsOptions` to Bun TLS options and throws at setup for unsupported options such as `pfx`. Bun's idle timeout defaults to 255 seconds, is configurable through `bun.idleTimeout`, and is disabled for `@Sse()` streams.

  Add `multipartLimits` (`fileSize`, `files`, `fields`, `parts`) for `multipart/form-data` bodies. The limits are enforced while the body streams in and reject before the rest of the body is read, with 413 for `fileSize` and 400 for the count limits, matching Nest's multer mapping; `bodyLimit` and `requestSizeLimits` still cap the whole body.

  `req.query` is now built on an object without a prototype, so query keys such as `__proto__`, `constructor`, or `toString` no longer shadow `Object.prototype` members.

  Cut per-request overhead on both runtimes: request metadata is computed once per request instead of in every middleware layer, `req.ip` and `req.headers` are computed on first read, body limits skip requests without a body and trust a `Content-Length` within the limit instead of buffering the body, bodies are read once without `Request.clone()`, the default parsers run as one middleware, SSE and socket bridges are created only when used, and replies build one `Response` (a lightweight `@hono/node-server` response on Node.js). On an Apple M4, a three-route Nest app went from 44.6k/40.3k/15.2k to about 121k/102k/83k req/s on Bun and from 32.2k/30.5k/18.1k to about 86k/74k/53k req/s on Node.js (`GET /`, `GET /users/:id`, `POST /echo`). `bun run bench` measures it locally.

  Fix an uncaught `ERR_INVALID_STATE` that crashed Node.js processes when a `HEAD` request was answered with a `StreamableFile` or a Node.js stream.

  Support NestJS 12 alongside NestJS 11: the `@nestjs/common` and `@nestjs/core` peer range is now `>=11.0.0 <13`. On NestJS 12 the adapter implements `@QueryMethod()` (HTTP `QUERY`) routes, the security hook behind `app.useSecurityHeaders()` and `app.enableCsrfProtection()`, `return503OnClosing`, and reports route-order sensitivity, so Nest keeps declaration-order route registration.

  Fix Hono routes mounted on the adapter's Hono instance (for example `@bull-board/hono` via `getInstance().route()`) failing with `c.req.query is not a function`. Nest now receives a request view whose `query` is the parsed object, while Hono's `ctx.req` keeps its `query()` method.

  Harden request and response handling: Node.js stream replies no longer crash the process when the stream fails before its first read; multipart part headers that Bun and Node.js parse differently (leading whitespace, bare CR or LF) are rejected with 400 so `multipartLimits` also hold on routes with parsing skipped or disabled; a request body replaced by middleware is always counted against the body limit; headers set by Hono middleware registered before Nest are kept on direct replies; and on NestJS 12 the security headers hook runs before body limits and parsing, applies to native `Response` and stream replies, and receives the same request object as Nest middleware.

  `req.query` is built from the raw URL with `URLSearchParams`, so it keeps `__proto__`-style keys on every supported Hono version. Nest's `req.headers` and the body limit path lookup follow a request replaced by earlier Hono middleware, and quoted multipart boundaries with a backslash or quote are rejected with 400 when `multipartLimits` are set.

## 0.3.0

### Minor Changes

- 0b7d41d: Complete Nest route, middleware, CORS, static asset, parser, SSE, and HTTP method compatibility; harden body limits, trusted proxy resolution, and stream lifecycle handling; and require Node 20, Hono 4.12.25+, and `@hono/node-server` 2.0.5+.

  `useBodyParser` now throws on invalid `limit` strings (supported units: b, kb, mb, gb, tb, pb) instead of silently disabling that parser's limit.

  Parser types registered with `useBodyParser` before `NestFactory.create` no longer suppress the remaining default JSON, text, form, and multipart parsers.

  Explicit `@Head()` handlers take precedence over the GET fallback for HEAD requests regardless of registration order (Express answers with whichever matching route was registered first); when every explicit HEAD handler passes the request on, for example on a host mismatch, the GET handler still answers it.

### Patch Changes

- cded3dd: Security: a `'*'` entry inside a CORS `origin` array is now matched literally, like Express `cors`, instead of allowing every origin. Configs such as `origin: ['https://app.example', '*']` with `credentials: true` previously reflected any request origin; they now only allow the listed origins. Use `origin: '*'` or `origin: true` to allow every origin.

## 0.2.0

### Minor Changes

- Add support for Nest StreamableFile, direct Node and Web stream returns, and server-sent events in the Hono adapter.

## 0.1.4

### Patch Changes

- Restore request body compatibility for Nest guards and middleware while preserving the raw Hono request body for downstream consumers like oRPC.

## 0.1.3

### Patch Changes

- Support named wildcard route params from Nest route patterns.

## 0.1.2

### Patch Changes

- Allow Node 18-compatible Hono dependencies by supporting `@hono/node-server` 1.19.11 and newer with `hono` 4.10.7 and newer.

## 0.1.1

### Patch Changes

- Loosen peer dependency ranges to support compatible Hono and NestJS versions.

## 0.1.0

### Minor Changes

- 9001e41: Initial public release of the NestJS Hono HTTP adapter.

  This release includes:

  - `HonoAdapter` for booting NestJS applications on Hono.
  - Bun-first HTTP serving through `@hono/node-server`.
  - Nest-compatible route registration for common HTTP methods and middleware.
  - Request metadata normalization for params, query strings, headers, base URL,
    and trusted proxy IPs.
  - JSON, text, form, and multipart body parsing.
  - Raw body support for JSON and text requests.
  - Segment-aware body parser skips for auth and webhook routes.
  - Global and route-specific request size limits.
  - Nest-compatible response handling for JSON, text, buffers, empty responses,
    redirects, headers, custom errors, and not found handlers.
  - CORS and static asset support.
  - `NestHonoRequest` type for adapter-provided request fields such as `body`,
    `rawBody`, `params`, `query`, `headers`, `ip`, and `baseUrl`.

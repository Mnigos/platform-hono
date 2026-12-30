# Security Policy

Report security issues through [GitHub's private vulnerability reporting
form](https://github.com/Mnigos/platform-hono/security/advisories/new).

Do not open public issues for suspected vulnerabilities or include sensitive
details in public discussions.

## Adapter Defaults

- Request bodies are limited before parsing by default.
- Forwarded client IP headers are ignored unless `trustProxy` is explicitly
  enabled.
- Malformed request bodies are rejected instead of being silently converted to
  empty objects.

- On Node.js, the server rejects a request target whose path (before `?` or
  `#`) contains a raw `\` or a `.` or `..` segment, raw, percent-encoded
  (`%2e%2e`), or mixed (`.%2e`), with `400 Bad Request`. Queries, names such
  as `/.well-known/` or `/file/.json`, and `%5C` are allowed.
- `Bun.serve` normalizes the URL before the app sees it: `/a/../b` arrives as
  `/b` and `\` as `/`. A proxy or WAF in front of a Bun app sees the
  original path, so have it normalize paths as well before it applies path
  rules.
- On Bun, a request without a valid absolute URL (a malformed `Host` such as
  `bad host`, `[::1` or `host:99999`, an empty authority as in `http:///a/b`,
  or HTTP/1.0 without `Host`) is rejected with `400 Bad Request`, and errors
  that escape the app get a plain `500` without details.
- A duplicated `Content-Type` is rejected with `400` when the request may
  carry a body, or when a body parser still runs for it (a `HEAD` request
  with a JSON type). Requests without a body are not checked.
- The adapter's first layer can answer a request before the body limits, any
  middleware, or a mounted Hono app. It sends three replies, none of which
  reads or limits the body, checked in this order:
  - the rejection of a security hook (`enableCsrfProtection()`),
  - the `503` of a `return503OnClosing` shutdown, which carries the headers of
    the security hooks and static CORS,
  - the answer to a preflight (`OPTIONS`) under static `enableCors()` options.
- For every other request, body limits run before any middleware, route, or
  mounted Hono app, and run again for a request that middleware replaced
  before a Nest route or Nest middleware runs. A Hono handler or mounted Hono
  app does not go through Nest's route layer, so a `ctx.req.raw` that Hono
  middleware replaced in front of it reaches it without a second check.
- When middleware registered before `NestFactory.create()` rewrites the
  `Content-Type` in place, the parser limit of the new type and
  `multipartLimits` are enforced before the body is parsed, also when a
  parser or that middleware already read the body.
- A `Content-Length` proves a body's size only on the request the server
  created. The body of any other request, such as one a wrapped `hono.fetch`
  built around a decompressed body, is counted, and so is a body a wrapper
  put on Node's `incoming.rawBody`. The length is the one the
  client sent: middleware that edits `Content-Length` or `Transfer-Encoding`
  on the request does not change how its body is limited.
- HTTP/2 request bodies on Node.js are always counted, also for `GET` and
  `HEAD` and when `Content-Length` is declared.
- A Node.js HTTP/1.x request whose body goes over its limit, by its declared
  `Content-Length` or while it is read, gets its `413` (or multipart `400`)
  with `Connection: close`. The rest of its body is read and thrown away, up
  to 64 MiB more and until 500 ms after the response, so a client still
  sending can read the response. Past either bound the request is destroyed.
  A half-read body never stays on a kept-alive connection. When the body
  limits that run before any middleware reject the request, requests the
  client pipelined behind it are dropped: they get no response and never
  reach the app. A rejection decided later, such as the parser limit of a
  `Content-Type` that asynchronous middleware rewrote, does not stop a
  pipelined request that already reached the app. A declared
  `Content-Length` above 64 MiB is refused unread, and the request is
  destroyed after the response. So is any body over its limit on HTTP/2,
  where only the stream ends, without `Connection: close`.
- Rejecting a request that middleware put in place of the server's own, or a
  native `Request` passed with Node.js bindings, does not read, close or
  destroy the connection, which carries another request.
- On Node.js a body is read from `IncomingMessage` directly only while
  `@hono/node-server` still owns it unread (no Fetch request created, no
  `rawBody`, no stream encoding, not read, errored, or aborted); every other
  body, a native or wrapped Fetch request's included, is read from its Fetch
  stream, within the same limits.
- `bun.maxRequestBodySize` is checked by Bun against the declared
  `Content-Length` on the supported Bun 1.3 releases. Streamed (chunked)
  bodies rely on the adapter's `bodyLimit` and `requestSizeLimits`. Bun 1.4
  also answers a chunked body above it with its own `413`, and a handler
  already reading that body has its read rejected.

- Security hook headers (`useSecurityHeaders()`, `enableCsrfProtection()`)
  and headers set through the adapter are added to every response a request
  gets once it reached the adapter: Nest replies, native `Response` objects
  (`Response.redirect()` and `fetch()` responses included), mounted Hono apps
  and Hono handlers, static files, error and not-found replies, and the
  `return503OnClosing` `503`. Headers the response sets itself win, `Vary`
  tokens are merged, and cookies are added to the response's own. An explicit
  `ctx.res = undefined` clears the headers buffered before it, so the next
  response does not get them, matching Hono's response reset.
- Static assets: every file is checked before it is opened. A path,
  directory index file, or precompressed sidecar (`.br`, `.zst`, `.gz`) that
  resolves outside the asset root, also through a symlink, is not served.
  Dotfiles are ignored (not found) by default, in the request path, a
  configured `path`, and the directory `index` file. Only a leading
  `.well-known` segment is exempt, so `/.well-known/security.txt` is served
  and `/.well-known/.secret` still follows `dotfiles`. Every precompressed
  sidecar `serveStatic()` could pick for the accepted encodings is checked,
  and the check and `serveStatic()` resolve the request path once, through
  one `rewriteRequestPath` call.
  The root is resolved once for every request, so a deploy can switch a
  symlinked root, and from then on a link back to the previous release leads
  outside the root.
  The check and the read are separate file system operations, so the
  adapter trusts the asset directory not to change between them: keep it
  read-only to the application and free of links created at runtime.
- A `Host` header with userinfo, a path, a query, a fragment, whitespace, or
  a comma is not used for the request host name; the request URL's host name
  is used instead.
- With `trustProxy`, an empty or malformed entry at the selected hop of a
  forwarded header rejects that header instead of using an entry further
  left: the next configured proxy header is tried, then the direct
  connection. Quoted `Forwarded` values are parsed as quoted strings while
  every quote is closed. Otherwise, and in every other header
  (`X-Forwarded-For` has no quoting), each comma ends an entry, so a client
  that sends a lone `"` cannot hide the entry its proxy appends.

Responses the server sends before a Hono context exists (the Node.js request
target `400`, the Bun URL `400`, Bun's `500` error handler, and Bun's own 413
for `bun.maxRequestBodySize`) do not go through Nest, so security hooks such
as `useSecurityHeaders()` and CORS do not add their headers to them.

Treat host headers, forwarded headers, redirect targets, and static asset
options as trust-boundary inputs owned by the consuming application.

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
  `bad host`, `[::1` or `host:99999`, or HTTP/1.0 without `Host`) is rejected
  with `400 Bad Request`, and errors that escape the app get a plain `500`
  without details.
- A duplicated `Content-Type` is rejected with `400` when the request may
  carry a body, or when a body parser still runs for it (a `HEAD` request
  with a JSON type). Requests without a body are not checked.
- Body limits run before any middleware, route, or mounted Hono app, and run
  again for a request that middleware replaced before a Nest route or Nest
  middleware runs. A Hono handler or mounted Hono app does not go through
  Nest's route layer, so a `ctx.req.raw` that Hono middleware replaced in
  front of it reaches it without a second check.
- During a `return503OnClosing` shutdown the body layer answers `503` before
  body limits and before any middleware or mounted Hono app.
- HTTP/2 request bodies on Node.js are always counted, also for `GET` and
  `HEAD` and when `Content-Length` is declared.
- A Node.js HTTP/1.x request whose body goes over its limit while it is read
  gets its `413` (or multipart `400`) with `Connection: close`, and the rest
  of its body is discarded, up to 1 MiB more and until 500 ms after the
  response, so a client still sending can read the response; past that the
  request is destroyed. A half-read body never stays on a kept-alive
  connection. A declared `Content-Length` over the limit is refused unread on
  Node's `IncomingMessage` itself, also with `Connection: close`, and the
  request is destroyed after the response. HTTP/2 streams end after the
  response, without `Connection: close`.
- On Node.js a body is read from `IncomingMessage` directly only while
  `@hono/node-server` still owns it unread (no Fetch request created, no
  `rawBody`, no stream encoding, not read, errored, or aborted); every other
  body, a native or wrapped Fetch request's included, is read from its Fetch
  stream, within the same limits.
- `bun.maxRequestBodySize` is checked by Bun against the declared
  `Content-Length` on the supported Bun 1.3 releases. Streamed (chunked)
  bodies rely on the adapter's `bodyLimit` and `requestSizeLimits`.

- Security hook headers (`useSecurityHeaders()`, `enableCsrfProtection()`)
  and headers set through the adapter are added to every response a request
  gets once it reached the adapter: Nest replies, native `Response` objects
  (`Response.redirect()` and `fetch()` responses included), mounted Hono apps
  and Hono handlers, static files, error and not-found replies, and the
  `return503OnClosing` `503`. Headers the response sets itself win, `Vary`
  tokens are merged, and cookies are added to the response's own.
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
  The check and the read are separate file system operations, so the
  adapter trusts the asset directory not to change between them: keep it
  read-only to the application and free of links created at runtime.
- A `Host` header with userinfo, a path, a query, a fragment, whitespace, or
  a comma is not used for the request host name; the request URL's host name
  is used instead.
- With `trustProxy`, an empty or malformed entry at the selected hop of a
  forwarded header, or a quoted `Forwarded` value that is never closed,
  rejects that header instead of using an entry further left: the next
  configured proxy header is tried, then the direct connection. Quoted
  `Forwarded` values are parsed as quoted strings.

Responses the server sends before a Hono context exists (the Node.js request
target `400`, the Bun URL `400`, Bun's `500` error handler, and Bun's own 413
for `bun.maxRequestBodySize`) do not go through Nest, so security hooks such
as `useSecurityHeaders()` and CORS do not add their headers to them.

Treat host headers, forwarded headers, redirect targets, and static asset
options as trust-boundary inputs owned by the consuming application.

# @mnigos/platform-hono

NestJS HTTP adapter for Hono. Supports Bun and Node.js, and runs `rigtch.fm` in
production.

<!-- benchmark-chart:start -->

<picture>
	<source media="(prefers-color-scheme: dark)" srcset="assets/benchmark-dark.svg">
	<img alt="Race chart of NestJS requests per second for GET /, fastest first, where a faster ball serves more requests per second: platform-hono on Bun 141,294, platform-node on Bun 120,587, platform-node on Node.js 110,347, platform-fastify on Node.js 103,280, platform-fastify on Bun 102,153, platform-hono on Node.js 101,533, platform-express on Bun 93,484, platform-express on Node.js 74,187. Apple M4 · wrk -t4 -c100, 3 s warmup. platform-hono, platform-fastify, platform-express, platform-node: NestJS 12.3.2." src="assets/benchmark-light.svg" width="880">
</picture>

<!-- benchmark-chart:end -->

On Bun, platform-hono is the fastest of these NestJS adapters: 17% ahead of
`@nestjs/platform-node`, 38% ahead of `@nestjs/platform-fastify`, and 51% ahead
of `@nestjs/platform-express`. On Node.js it is 8% behind platform-node, 2%
behind platform-fastify, and 37% ahead of platform-express.

<!-- benchmark-table:start -->

| Runtime | platform-hono | vs platform-fastify | vs platform-express | vs platform-node |
| --- | ---: | ---: | ---: | ---: |
| Bun | 141,294 req/s | +38% | +51% | +17% |
| Node.js | 101,533 req/s | −2% | +37% | −8% |

Requests per second for `GET /` on Apple M4 with `wrk -t4 -c100` after a 3 s warmup, following the [NestJS benchmark methodology](https://github.com/nestjs/nest/pull/18063). platform-hono, platform-fastify, platform-express, and platform-node run NestJS 12.3.2. To measure the adapter on your machine, see [bench/README.md](bench/README.md).

<!-- benchmark-table:end -->

## Installation

```bash
bun add @mnigos/platform-hono hono @hono/node-server @nestjs/common @nestjs/core
```

`@nestjs/common`, `@nestjs/core`, `hono`, and `@hono/node-server` are peer
dependencies. NestJS 11 and 12 are supported. On NestJS 12 the adapter also
supports `@QueryMethod()` routes, `app.useSecurityHeaders()`,
`app.enableCsrfProtection()`, and the `return503OnClosing` option.

This package is ESM-only. CommonJS `require()` is not supported.

## Bootstrap

```ts
import { NestFactory } from '@nestjs/core'
import { HonoAdapter } from '@mnigos/platform-hono'
import { AppModule } from './app.module'

const adapter = new HonoAdapter()
const app = await NestFactory.create(AppModule, adapter)

await app.listen(3000)
```

## Runtime

On Bun, the adapter serves Hono directly with `Bun.serve`. On Node.js it uses
`@hono/node-server`. The default `runtime: 'auto'` picks Bun whenever the `Bun`
global exists, so the same application code runs on both.

```ts
// Bun.serve on Bun, @hono/node-server on Node.js (default)
new HonoAdapter({ runtime: 'auto' })

// Always use @hono/node-server, including on Bun through node:http
new HonoAdapter({ runtime: 'node' })

// Require Bun; Nest bootstrap fails on Node.js
new HonoAdapter({ runtime: 'bun' })
```

`Bun.serve` skips the `node:http` compatibility layer and the
`IncomingMessage` to Fetch `Request` conversion, so it is the faster path on
Bun.

On Node.js, reply bodies are built as `@hono/node-server`'s lightweight
`Response`, which the server writes without reading a Fetch body stream. The
adapter swaps the global `Response` only while Hono builds that response and
restores it right away, so application code keeps the native `Request` and
`Response`.

### Bun server

`app.getHttpServer()` returns a small wrapper around `Bun.serve` instead of a
Node.js `http.Server`. It supports what Nest needs: `listen()`, `address()`,
`close()`, `closeAllConnections()`, `listening`, and the `listening`, `error`,
and `close` events. Code that relies on Node.js server internals, such as
`server.on('connection')`, sockets, `server.timeout`, or WebSocket upgrades
through `node:http`, needs `runtime: 'node'`.

HTTPS works through Nest `httpsOptions`. The Bun path accepts `key`, `cert`,
`ca`, `passphrase`, `requestCert`, `rejectUnauthorized`, and `secureOptions`.
Other options, such as `pfx`, throw during `NestFactory.create`. With
`httpsOptions` the wrapper is an `instanceof tls.Server`, like Node.js'
`https.Server`, which NestJS 12.3 and later check to report `https://` from
`app.getUrl()`. Bun's own `node:https` server is not a `tls.Server`, so with
`runtime: 'node'` on Bun, NestJS 12.3 and later report `http://` for an HTTPS
app.

Bun closes connections that stay idle, including slow handlers that have not
written a byte yet. The adapter sets Bun's `idleTimeout` to its maximum of 255
seconds. Load balancers commonly close idle keep-alive connections after 60
seconds; a shorter server timeout lets Bun close a connection the balancer is
about to reuse, which the client sees as a 502. The long default also keeps a
slow handler from being cut off before it writes its first byte. Change it with
`bun.idleTimeout` (`0` disables it):

```ts
new HonoAdapter({ bun: { idleTimeout: 60 } })
```

Streamed replies are exempt while they stream: `@Sse()`, a returned
`ReadableStream`, Node.js `Readable`, `StreamableFile`, or `Response` with a
body. The adapter calls `server.timeout(request, 0)` when Bun starts sending
the stream and restores `idleTimeout` when the stream ends, so a stream can stay
silent between writes for any length of time, and the keep-alive connection is
closed after `idleTimeout` again once the stream is done. The handler's work
before it returns the stream still counts as idle time. A Hono route mounted on
`app.getHttpAdapter().getInstance()` does not go through the adapter's reply
path, so a long silent stream there needs its own
`c.env.timeout(c.req.raw, 0)`. Proxies and load balancers in front of the app
have their own idle limits, so long silent SSE streams usually still need an
application-level heartbeat, such as a `: ping` comment every 30 seconds.

A long idle timeout also keeps slow clients connected longer, and a client that
stops reading a streamed reply is not timed out. Put slow-client (Slowloris)
protection at the edge, in the load balancer or reverse proxy in front of the
app.

Request size limits are enforced by the adapter on both runtimes. `Bun.serve`
does not expose `GET` and `HEAD` request bodies, so they are never parsed or
limited on Bun. `Bun.serve` itself accepts any body size by default, so the
adapter answers oversized bodies with Nest's 413 error, CORS, and security
headers. Set `bun.maxRequestBodySize` (bytes, a positive integer) to also cap
bodies in Bun; Bun answers a body above it with its own bare 413:

```ts
new HonoAdapter({ bun: { maxRequestBodySize: 50 * 1024 * 1024 } })
```

On the supported Bun 1.3 releases this cap is checked against the declared
`Content-Length` before dispatch, so a streamed (chunked) body is still
limited by the adapter's `bodyLimit` and `requestSizeLimits`. Keep those set.
Bun 1.4 also answers a chunked body above the cap with its own 413, and a
handler that is already reading the body has its read rejected.

The adapter answers a request Bun cannot build a valid absolute URL for, such
as one with a malformed `Host` header (`bad host`, `[::1`, `host:99999`) or an
HTTP/1.0 request without `Host`, with `400 Bad Request` before the app sees
it. Errors that escape the app are answered with
a plain `500 Internal Server Error`, never Bun's development error page. `req.on('close')` fires when the client disconnects; on Bun it
does not fire after a completed response.

Inside Hono handlers on Bun, `c.env` is the `Bun.serve` server, so
`getConnInfo` from `hono/bun` works. Use `getConnInfo` from
`@hono/node-server/conninfo` with `runtime: 'node'`.

## CORS

Use Nest's normal CORS API:

```ts
const adapter = new HonoAdapter()
const app = await NestFactory.create(AppModule, adapter)

app.enableCors({
	origin: 'https://example.com',
})
```

Responses whose allowed origin depends on the request (an origin callback, a
per-request options delegate, or any origin other than `*`) carry
`Vary: Origin`, also when the origin is denied. `Vary` tokens already on the
response, such as `Accept-Encoding`, are kept.

Static options (an options object without an origin callback) run in the
adapter's first layer, ahead of all middleware, so early responses such as
`413` or the `return503OnClosing` `503` carry the CORS headers, preflights are
answered before any middleware runs, and the fast paths stay on. An origin
callback or options delegate runs as middleware at the point `enableCors()` is
called, which keeps the fast paths off.

Only the first `enableCors()` call can use that first layer. A later call, also
one with static options (for example after a dynamic one), runs as middleware at
the point it is called. It cannot add CORS headers to responses the first layer
has already returned, including the `return503OnClosing` `503`.

## Static Assets

`app.useStaticAssets()` serves files with `@hono/node-server`'s
`serveStatic()`. Every file is checked before it is opened: a path, directory
index file, or precompressed sidecar (`.br`, `.zst`, `.gz`) that resolves
outside the asset root, also through a symlink, is not served. The root itself
may be a symlink that a deploy points at another directory.

Dotfiles follow Express `serve-static`'s `dotfiles` option. The default,
`'ignore'`, treats them as not found; `'deny'` answers `403`; `'allow'`
serves them. The policy covers the request path, a configured `path`, and
the directory `index` file. Only a leading `.well-known` segment is exempt:
`/.well-known/security.txt` is always served, while `/.well-known/.secret`
follows `dotfiles`. With `precompressed`, every sidecar of an encoding the
client accepts is checked, for the file types `serveStatic()` compresses.

```ts
app.useStaticAssets(join(__dirname, 'public'), {
	dotfiles: 'deny',
	prefix: '/assets',
})
```

## Body Parsing

Request body parsing is enabled by default unless Nest is bootstrapped with
`bodyParser: false`.

The adapter parses JSON, text, form, and multipart request bodies and stores the
parsed value on `req.body` for Nest controllers and decorators. `GET` requests
are not parsed, so their `req.body` stays `undefined` whatever their
`Content-Type`: neither `Bun.serve` nor `@hono/node-server` exposes a `GET`
request body.

```ts
const app = await NestFactory.create(AppModule, new HonoAdapter(), {
	bodyParser: false,
})
```

Body limits run in an adapter layer that comes before every middleware,
route, and mounted Hono app, wherever they are registered. In a common setup
the parsers run in that same layer, so middleware already sees `req.body`.
When middleware or a Hono app is registered on the adapter before
`initHttpServer()` (before `NestFactory.create()` or `app.init()`), the
default parsers, and every parser registered from then on, are deferred to a
layer added at initialization, so that middleware can still rewrite the
request (its body or `Content-Type`) before they read it. A Nest route
registered ahead of that layer parses the body itself before its handler
runs. A parser added with `useBodyParser()` applies from the moment it is
registered, before or after `NestFactory.create()`, also with
`bodyParser: false`. The
names `json` and `application/json`, `text` and `text/plain`, `urlencoded` and
`application/x-www-form-urlencoded`, and `raw` and `application/octet-stream`
are one parser each: `text/plain` parses every `text/*` type, and the latest
limit given for either name wins.

When middleware replaces `ctx.req.raw` (to rewrite the URL or the body), the
adapter checks the new request against the body limits again before the Nest
handler runs, and parses its body again unless the middleware set `req.body`
itself.

A request that may carry a body (and any `HEAD` request a parser matches)
with two `Content-Type` headers, or one whose value has a comma outside a
quoted parameter (`application/json, text/plain`), is rejected with 400.

## Parser Skips

Use `skipBodyParserFor` for routes that need the original request stream, such
as better-auth or webhook endpoints:

```ts
const adapter = new HonoAdapter({
	skipBodyParserFor: ['/api/auth', '/webhooks/stripe'],
})
```

Path matching is segment-aware. A policy for `/api/auth` matches `/api/auth`
and `/api/auth/session`, but not `/api/authentication`.

## Raw Body

When Nest enables `rawBody`, JSON and text bodies are read once. The adapter
stores `req.rawBody` and parses the same payload, avoiding a second stream read.

```ts
const app = await NestFactory.create(AppModule, new HonoAdapter(), {
	rawBody: true,
})
```

## Request Size Limits

The adapter applies a default body limit of 1 MiB to every request body,
including routes where parsing is skipped or disabled.

Configure `bodyLimit` to change the global default, or set `bodyLimit: false`
to disable the global default:

```ts
const adapter = new HonoAdapter({
	bodyLimit: 2 * 1024 * 1024,
})
```

Use route-specific `requestSizeLimits` for upload-heavy paths:

```ts
const adapter = new HonoAdapter({
	requestSizeLimits: [
		{
			path: '/api/uploads',
			maxBytes: 10 * 1024 * 1024,
			errorMessage: 'Upload payload too large',
		},
	],
})
```

If multiple request size limits match, the longest matching path wins.

A `useBodyParser()` limit (`app.useBodyParser('json', { limit: '100kb' })`)
only lowers the limit for bodies of its type, also on `skipBodyParserFor`
routes. It never raises `bodyLimit` or a matching `requestSizeLimits` entry;
use `requestSizeLimits` for a route that needs a larger cap. When both limits
are equal, the `requestSizeLimits` error message wins.

A `Content-Length` that is not plain decimal digits (`10abc`, `-1`, `10, 20`)
is never trusted: the adapter counts the body instead. HTTP/2 requests are
always counted, since HTTP/2 can send a body without `Content-Length`.

Malformed JSON and form bodies are rejected as bad requests. Payloads exceeding
the configured limit are rejected as payload-too-large errors.

## Multipart Limits

Use `multipartLimits` to cap `multipart/form-data` bodies part by part:

```ts
const adapter = new HonoAdapter({
	multipartLimits: {
		fileSize: 5 * 1024 * 1024,
		files: 3,
		fields: 20,
		parts: 25,
	},
})
```

- `fileSize`: maximum bytes of a single file
- `files`: maximum number of file parts
- `fields`: maximum number of non-file fields
- `parts`: maximum number of parts, files and fields combined

The limits are checked while the body streams in, so a request is rejected as
soon as it crosses a limit, before the rest of the body is read or parsed.
Status codes match Nest's multer integration: a file over `fileSize` is
rejected as payload-too-large (413, `File too large`), and too many files,
fields, or parts as a bad request (400, `Too many files`, `Too many fields`,
`Too many parts`). The body limits still apply to the whole multipart body.
Part headers must be plain `Name: value` lines separated by CRLF, and a
quoted boundary must not contain a backslash or quote; other forms, which Bun
and Node.js parse differently, are rejected as a bad request.
The parsed `FormData` is checked against the same limits as well. Where Bun's
and Node.js's multipart parsers read a body differently, the streaming check
counts the larger interpretation, and a `Content-Type` with more than one
`boundary=` is rejected as a bad request. Like `bodyLimit`, multipart limits
also apply to routes listed in `skipBodyParserFor`.

## Proxy Trust

Forwarded client IP headers are ignored by default. This prevents direct clients
from spoofing `req.ip` with headers such as `x-forwarded-for`.

Enable `trustProxy` only when the application is deployed behind a trusted proxy:

```ts
const adapter = new HonoAdapter({
	trustProxy: true,
})
```

By default, trusted proxy mode accepts only `x-forwarded-for`. Without trusted
proxy mode, `req.ip` comes from the direct socket connection when available.
The rightmost forwarded address is used, which is safe for a trusted proxy that
appends the connecting client address. Each comma-separated entry is one hop,
empty entries included, and commas or semicolons inside quoted `Forwarded`
values do not split it. When a quote in `Forwarded` is never closed, every
comma splits it, as in the other headers. When the selected entry is empty or
not an IP address, the header is skipped: the next configured header is tried,
and `req.ip` falls back to the direct connection when none yields an address.

To restrict the accepted headers:

```ts
const adapter = new HonoAdapter({
	trustProxy: {
		headers: ['cf-connecting-ip'],
	},
})
```

For multiple trusted proxies, set `trustedHops` to select the client address
from right to left:

```ts
const adapter = new HonoAdapter({
	trustProxy: { trustedHops: 2 },
})
```

Host headers and redirect targets remain caller-controlled HTTP input. Validate
public origins and redirect destinations in application code before using them
for security-sensitive flows.

## Request Type

The adapter attaches Nest-compatible fields to Hono's request object. Use
`NestHonoRequest` when a controller needs to type `@Req()` access:

```ts
import { Controller, Post, Req } from '@nestjs/common'
import type { NestHonoRequest } from '@mnigos/platform-hono'

@Controller()
export class WebhookController {
	@Post('/webhooks/example')
	handleWebhook(@Req() req: NestHonoRequest) {
		return {
			body: req.body,
			rawBody: req.rawBody,
		}
	}
}
```

Adapter-provided request fields include `body`, `rawBody`, `params`, `query`,
`headers`, `ip`, and `baseUrl`. `req.headers`, and `req.ip` on Bun or with `trustProxy`,
are computed on first read. On requests the fast path serves (`GET`, and
`POST`, `PUT`, `PATCH`, `DELETE` or `QUERY` without a body or `Content-Type`, to
Nest routes without Nest middleware, dynamic CORS, static assets, or other Hono
middleware in front of them), `req.headers`, `req.ip`, `req.on`, `req.socket`
(Node.js), `ctx.raw`, `ctx.res`, and `ctx.getHeaders()` come from an
adapter-owned prototype instead of own properties: they read the same, but
`Object.keys()`, object spread, and `JSON.stringify()` do not list them. After a body is parsed, or read to count it against
the body limits, `req.raw` is an unread copy of the request with the exact
body bytes, created on first access, so consumers such as oRPC can still read
the body. Nest's request metadata (`req.query`, `req.headers`, `req.ip`, the
method, URL and host name Nest reads) and CORS are read without creating it;
Hono's `ctx.req.url`, `ctx.req.method` and `ctx.req.header()` create it in your
own Hono middleware. A body is read once: a chunked body read to count it is
parsed from the same bytes.

`req.query` and form bodies are objects without a prototype, so keys such as
`__proto__`, `constructor`, or `toString` are plain values and cannot shadow
`Object.prototype` members.

Nest middleware, guards, and handlers receive a view over Hono's request:
`req.query` there is the parsed object Nest expects, and every other field
and Hono method reads through to `ctx.req`. Hono's own `ctx.req` keeps its
`query()`, `queries()`, `param()`, and `header()` methods, so Hono apps mounted
on the adapter instance, such as `@bull-board/hono`, work alongside Nest:

```ts
const hono = app.getHttpAdapter().getInstance()
hono.route('/admin/queues', serverAdapter.registerPlugin())
```

## Trailing Slashes

The adapter's Hono instance uses Hono's default strict routing, like Nest's
Fastify adapter: `/users/42/` does not match `/users/:id` (Nest's Express
adapter matches both). The same applies to Hono apps mounted with
`hono.route()`: `@bull-board/hono` serves its UI at `/admin/queues`, not
`/admin/queues/`. Redirect the trailing-slash path if clients use it:

```ts
hono.get('/admin/queues/', ctx => ctx.redirect('/admin/queues'))
```

## Response Support

The adapter supports common Nest controller return values:

- JSON-serializable objects and arrays
- strings, numbers, booleans, buffers, and empty responses
- `Promise` and non-SSE `Observable` values resolved by Nest
- `Response` instances from the Fetch API
- `StreamableFile`
- Node.js `Readable` streams
- Web `ReadableStream` streams
- `@Redirect()`, `@Header()`, and `@HttpCode()`
- `@Sse()` handlers returning `Observable<MessageEvent>`

Stream chunks must be strings, `Uint8Array`/`Buffer`, or `ArrayBuffer`.
Object-mode stream chunks are rejected instead of being stringified.

```ts
import { Controller, Get, Sse, StreamableFile } from '@nestjs/common'
import { createReadStream } from 'node:fs'
import { interval, map } from 'rxjs'

@Controller()
export class FilesController {
	@Get('/file')
	file() {
		return new StreamableFile(createReadStream('report.pdf'), {
			type: 'application/pdf',
			disposition: 'attachment; filename="report.pdf"',
		})
	}

	@Get('/raw-stream')
	rawStream() {
		return createReadStream('report.pdf')
	}

	@Sse('/events')
	events() {
		return interval(1000).pipe(map(() => ({ data: { ok: true } })))
	}
}
```

The following Nest response features are intentionally deferred:

- `@Render()` and template/view-engine rendering
- Express/Fastify-style manual response APIs via `@Res()`, such as `res.send()`,
  `res.json()`, `res.end()`, or `stream.pipe(res)`

## Compatibility

| Area | Status |
| --- | --- |
| NestJS controllers and decorators | Supported |
| Hono node server | Supported |
| `Bun.serve` on Bun | Supported |
| JSON, text, form, and multipart bodies | Supported |
| Raw body for JSON and text | Supported |
| Controller `Response`, `StreamableFile`, Node stream, and Web stream returns | Supported |
| Nest `@Sse()` server-sent events | Supported |
| Static assets | Supported |
| CORS | Supported |
| Standard and WebDAV HTTP method decorators | Supported |
| oRPC | Supported |
| better-auth | Supported |
| nestjs-better-auth | Supported |
| Express/Fastify-style manual `@Res()` APIs | Deferred |
| Nest versioning | Unsupported |
| Nest views/templates | Unsupported |

oRPC (`@orpc/nest`), better-auth and `@thallesp/nestjs-better-auth` run in production on [rigtch.fm](https://rigtch.fm) with this adapter.

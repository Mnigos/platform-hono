# Benchmark

`bench/app.mjs` is a three-route Nest app (`GET /`, `GET /users/:id`,
`POST /echo`) that runs the built adapter from `dist/`. `bench/run.sh` builds
the package, starts the app on each target, and measures it with
[wrk](https://github.com/wg/wrk) (`brew install wrk`), 4 threads and 100
connections, after a 3 second warmup.

```bash
bun run bench              # Bun.serve on Bun, @hono/node-server on Node.js
bun run bench bun-node     # Bun with runtime: 'node' (node:http compatibility)
DURATION=15s bun run bench node
```

Run it on an otherwise idle machine and compare runs against each other, not
against numbers from other hardware. It is not part of `prepublish:check`.

## Matrix

`bun run bench:matrix` builds the package and measures 11 scenarios without
`wrk` or any extra dependency. Each scenario starts `bench/matrix-app.mjs` in
its own Bun or Node.js process, checks one response's status and body, then
loads it from worker threads (`bench/matrix-load.mjs`) in a separate process over raw keep-alive
HTTP/1.1 (warmup, then repeated runs). It prints median req/s, p95 and p99
latency, and the server's RSS after the runs. All load workers share one time
window per run, and req/s and percentiles count only responses completed inside
it: `n/a` (`null` in JSON) when none were, `>1000` past the 1 s histogram.
Requests still in flight at the end get up to 1 s to finish and count only if
they fail. A request that gets no complete response within 2 s, or whose
connection drops mid-response, counts as one error; sockets the server closes
with `Connection: close` reconnect.

| Scenario | Request |
| --- | --- |
| `get-root` | `GET /`, plain text |
| `get-param` | `GET /users/42`, JSON |
| `get-cors` | `GET /` with static `enableCors()` |
| `options-cors` | `OPTIONS /` preflight, 204 |
| `get-security-headers` | `GET /` with the same 6 headers from `useSecurityHeaders()` on Nest 12 and a hook on Nest 11 |
| `get-headers-guard` | `GET /guarded`, a guard reading 12 headers twice |
| `get-middleware` | `GET /mw`, global and route-scoped Nest middleware |
| `post-json` | `POST /echo`, `Content-Length` JSON |
| `post-chunked` | `POST /echo`, chunked JSON |
| `post-skip-stream` | `POST /stream`, raw body under `skipBodyParserFor` |
| `not-found` | `GET /missing`, 404 |

```bash
bun run bench:matrix                                  # both runtimes, every scenario
bun run bench:matrix -- --target node --scenario post-json,post-chunked
bun run bench:matrix -- --runs 5 --duration 8000 --json > before.json
bun run bench:matrix -- --adapter hono,express        # compare Nest adapters
```

Options: `--target bun,node`, `--adapter hono|node|fastify|express`,
`--scenario`, `--runs` (3), `--duration` and `--warmup` in ms (5000, 1000),
`--connections` (64), `--threads` (2 load workers), `--port` (3100, 0 for any
free port), `--json`. Invalid values stop the run before it starts.
The other adapters (`@nestjs/platform-node`, `@nestjs/platform-fastify`,
`@nestjs/platform-express`) are not dependencies of this package; install them
in a benchmark checkout to compare them, otherwise the run stops with a message.
The default port stays below 60000 so the Node fast path sees the same `Host`
handling a typical deployment gets.

## README chart

`bench/results.json` holds the numbers shown at the top of the main README,
measured with the [NestJS benchmark](https://github.com/nestjs/nest/pull/18063)
apps. After a new measurement, update it and regenerate the chart SVGs in
`assets/` and the README chart and table blocks:

```bash
bun bench/chart.ts
```

`setup.nest` is the NestJS version of every adapter not listed under the
optional `nestBuilds` or `unreleased`. `nestBuilds` names another NestJS build
that some released adapters run, and adapters listed under `unreleased` are
labelled as unreleased with their own NestJS version. An adapter only appears
for the runtimes that have a measurement. `platform-node` runs on Bun through
Bun's `node:http` compatibility. `bun run test` fails while the chart or README
is out of date with `results.json`.

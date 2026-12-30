import type { Context } from 'hono'

interface BunServerBindings {
	requestIP: (request: Request) => { address: string } | null
	timeout: (request: Request, seconds: number) => void
}

/** The headers `Bun.serve` framed a request's body by, as they arrived. */
interface BunFramingSnapshot {
	contentLength: string | null
	transferEncoding: string | null
}

/** The idle timeout each `Bun.serve` server applies, in seconds. */
const idleTimeouts = new WeakMap<object, number>()

/** How many streams keep the idle timeout of a request lifted. */
const suspensionCounts = new WeakMap<Request, number>()

/** The requests `Bun.serve` created for a `BunHttpServer`. */
const framingSnapshots = new WeakMap<Request, BunFramingSnapshot>()

/**
 * Records a request as created by `Bun.serve`, with the headers that frame
 * its body. It runs before any middleware, whose later edits to the request
 * headers say nothing about the body the client sent. `GET` requests are
 * skipped: Bun exposes no body for them, so nothing asks.
 */
export function markBunServerRequest(request: Request) {
	if (request.method === 'GET') return
	const { headers } = request
	framingSnapshots.set(request, {
		contentLength: headers.get('content-length'),
		transferEncoding: headers.get('transfer-encoding'),
	})
}

/** The framing headers recorded for a request `Bun.serve` created. */
export function getBunFramingSnapshot(request: Request) {
	return framingSnapshots.get(request)
}

/**
 * Whether `Bun.serve` created exactly this request. A request a wrapped
 * `hono.fetch` built (a decompressed body under the headers of the compressed
 * one) is not framed by Bun, although it arrives with the same server.
 */
export function isBunServerRequest(request: Request) {
	return framingSnapshots.has(request)
}

/**
 * Returns the `Bun.serve` server Hono receives as `env` when the adapter runs
 * on Bun, or `undefined` on the `@hono/node-server` path.
 */
export function getBunServer(ctx: Context) {
	const env = ctx.env as Partial<BunServerBindings> | undefined
	if (typeof env?.requestIP !== 'function') return
	return env as BunServerBindings
}

/**
 * Records the idle timeout a `Bun.serve` server applies to its connections,
 * which `suspendBunIdleTimeout` restores once a stream ends.
 */
export function setBunIdleTimeout(server: object, seconds: number) {
	idleTimeouts.set(server, seconds)
}

/**
 * Lifts Bun's idle timeout for a streamed response, so a stream that writes
 * nothing for longer than `idleTimeout` is not cut. Bun keeps the lifted
 * timeout on the keep-alive connection after the response, so call the
 * returned function before the stream closes to restore the server's timeout;
 * Bun ignores it once the response has completed. The timeout is restored
 * when every stream that lifted it for the request has ended: the late
 * `close` of a replaced SSE stream must not restore it under the stream sent
 * instead. Returns nothing outside Bun.
 */
export function suspendBunIdleTimeout(
	ctx: Context,
	request: Request = ctx.req.raw
) {
	const server = getBunServer(ctx)
	if (!server) return
	const count = suspensionCounts.get(request) ?? 0
	suspensionCounts.set(request, count + 1)
	if (count === 0) server.timeout(request, 0)
	const idleTimeout = idleTimeouts.get(server)
	if (idleTimeout === undefined) return
	let restored = false
	return () => {
		if (restored) return
		restored = true
		const remaining = (suspensionCounts.get(request) ?? 1) - 1
		suspensionCounts.set(request, remaining)
		if (remaining === 0) server.timeout(request, idleTimeout)
	}
}

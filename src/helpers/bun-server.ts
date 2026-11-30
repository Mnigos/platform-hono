import type { Context } from 'hono'

interface BunServerBindings {
	requestIP: (request: Request) => { address: string } | null
	timeout: (request: Request, seconds: number) => void
}

const IDLE_TIMEOUTS = new WeakMap<object, number>()
const SUSPENDED_REQUESTS = new WeakSet<Request>()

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
	IDLE_TIMEOUTS.set(server, seconds)
}

/**
 * Lifts Bun's idle timeout for a streamed response, so a stream that writes
 * nothing for longer than `idleTimeout` is not cut. Bun keeps the lifted
 * timeout on the keep-alive connection after the response, so call the
 * returned function before the stream closes to restore the server's timeout;
 * Bun ignores it once the response has completed. Returns nothing outside
 * Bun and while the request's timeout is already lifted, so only the first
 * caller restores it; a stream sent after that restore lifts it again.
 */
export function suspendBunIdleTimeout(
	ctx: Context,
	request: Request = ctx.req.raw
) {
	const server = getBunServer(ctx)
	if (!server || SUSPENDED_REQUESTS.has(request)) return
	SUSPENDED_REQUESTS.add(request)
	server.timeout(request, 0)
	const idleTimeout = IDLE_TIMEOUTS.get(server)
	if (idleTimeout === undefined) return
	let restored = false
	return () => {
		if (restored) return
		restored = true
		SUSPENDED_REQUESTS.delete(request)
		server.timeout(request, idleTimeout)
	}
}

import type { Context } from 'hono'

interface BunServerBindings {
	requestIP: (request: Request) => { address: string } | null
	timeout: (request: Request, seconds: number) => void
}

/** The requests `Bun.serve` created for a `BunHttpServer`. */
const serverRequests = new WeakSet<Request>()

/**
 * Records a request as created by `Bun.serve`, which frames its body by its
 * `Content-Length`. `GET` requests are skipped: Bun exposes no body for them,
 * so nothing asks.
 */
export function markBunServerRequest(request: Request) {
	if (request.method !== 'GET') serverRequests.add(request)
}

/**
 * Whether `Bun.serve` created exactly this request. A request a wrapped
 * `hono.fetch` built (a decompressed body under the headers of the compressed
 * one) is not framed by Bun, although it arrives with the same server.
 */
export function isBunServerRequest(request: Request) {
	return serverRequests.has(request)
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

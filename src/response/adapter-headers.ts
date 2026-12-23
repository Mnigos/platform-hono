import type { Context } from 'hono'
import {
	type AdapterHeader,
	getBufferedHeader,
	getContextTracking,
	getUntouchedTracking,
	replaceResponseHeaders,
	takeAdapterHeaders,
} from './context-tracking'
import { applyBufferedDefaults, mergeVary } from './vary'

/**
 * Applies headers the adapter buffered while the context stayed untouched to
 * a reply built without Hono's store, as defaults: a header the reply sets
 * itself wins, `Vary` tokens are merged, and cookies are added to the
 * reply's own. Only a reply the adapter built from the context (`owned`) is
 * changed in place; any other reply is copied, so a shared `Response` never
 * keeps request headers, and the copy replaces it on the context. Returns
 * the reply the context now holds.
 */
export function applyAdapterHeaders(
	ctx: Context,
	response: Response,
	buffered: readonly AdapterHeader[],
	owned = false
) {
	if (owned) {
		applyBufferedDefaults(response.headers, buffered)
		return response
	}
	const headers = new Headers(response.headers)
	applyBufferedDefaults(headers, buffered)
	return replaceResponseHeaders(ctx, response, headers)
}

/**
 * Puts the headers still buffered on the context onto the response it holds,
 * for a reply that bypassed the adapter's `reply()` (a Hono handler or
 * mounted app, the shutdown `503`, a native `Response` from middleware). Runs
 * once: the buffer is cleared. The `Vary` tokens static CORS requires are
 * added back when the buffer moved into Hono's store before the reply, where
 * a later `ctx.header('Vary')` may have replaced them.
 */
export function flushAdapterHeaders(ctx: Context) {
	const tracking = getContextTracking(ctx)
	if (!(ctx.finalized && (tracking?.adapterHeaders || tracking?.varyDrained)))
		return
	const buffered = takeAdapterHeaders(ctx)
	if (buffered) applyAdapterHeaders(ctx, ctx.res, buffered)
	if (tracking.varyDrained && tracking.requiredVary)
		restoreVary(ctx, tracking.requiredVary)
}

/**
 * Adds `Vary` tokens a later handler may have dropped back to the context's
 * final response, keeping its own tokens first. The response is copied, not
 * changed in place, since it may be shared between requests.
 */
export function restoreVary(ctx: Context, required: string) {
	const response = ctx.res
	const current = response.headers.get('vary')
	const merged = mergeVary(current, required)
	if (merged === current) return
	const headers = new Headers(response.headers)
	headers.set('vary', merged)
	replaceResponseHeaders(ctx, response, headers)
}

/**
 * The `Content-Type` set for the reply so far. While the context is
 * untouched it is read from the buffered headers, so an error reply does not
 * create Hono's response just to find none.
 */
export function getReplyContentType(ctx: Context) {
	if (getUntouchedTracking(ctx)) return getBufferedHeader(ctx, 'content-type')
	return ctx.res.headers.get('Content-Type')
}

import type { Context, MiddlewareHandler } from 'hono'
import { runSecurityHooks, type SecurityRequestHook } from '../helpers/nest-12'
import type { HonoAdapterOptions } from '../options'
import { flushAdapterHeaders } from '../response/adapter-headers'
import { getNestRequest } from './nest-request'
import { getRequestState } from './request-state'

/**
 * The work of the adapter's first Hono layer: sets up the request state and
 * runs the Nest 12 security hooks, which throw to reject the request.
 */
export function prepareRequest(
	ctx: Context,
	options: HonoAdapterOptions,
	securityHooks: readonly SecurityRequestHook[]
) {
	const state = getRequestState(ctx, options)
	if (securityHooks.length > 0)
		runSecurityHooks(ctx, getNestRequest(ctx.req), securityHooks)
	return state
}

/**
 * Creates the adapter's first Hono layer, registered for every request before
 * any other middleware. Headers the adapter buffered that no reply took (a
 * Hono handler or mounted Hono app answered, or the shutdown `503`) are put
 * on the response once the rest of the chain finished.
 */
export function createRequestLayer(
	options: HonoAdapterOptions,
	securityHooks: readonly SecurityRequestHook[]
): MiddlewareHandler {
	return (ctx, next) => {
		const state = prepareRequest(ctx, options, securityHooks)
		return next().then(result => {
			if (state.adapterHeaders) flushAdapterHeaders(ctx)
			return result
		})
	}
}

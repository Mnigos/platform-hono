import type { Context, MiddlewareHandler } from 'hono'
import {
	createShutdownResponse,
	runSecurityHooks,
	type SecurityRequestHook,
} from '../helpers/nest-12'
import type { StaticCors } from '../helpers/static-cors'
import type { HonoAdapterOptions } from '../options'
import { flushAdapterHeaders } from '../response/adapter-headers'
import { buildShutdownResponse } from '../response/direct-response'
import { getNestRequest } from './nest-request'
import { getRequestState } from './request-state'

/**
 * Request layer settings that change after the adapter is created: static
 * CORS from `enableCors()`, and the `return503OnClosing` check from
 * `initHttpServer()`.
 */
export interface RequestLayerControls {
	cors?: StaticCors
	/** Set by the first `enableCors()` call, static or not. */
	corsRegistered?: boolean
	/** While it returns `true`, requests are answered with `503`. */
	isShuttingDown?: () => boolean
}

const NO_CONTROLS: RequestLayerControls = {}

/**
 * Stores an early response on the context with the headers the adapter
 * buffered, as the request layer does after `next()`.
 */
function finishEarly(ctx: Context, response: Response) {
	ctx.res = response
	flushAdapterHeaders(ctx)
	return ctx.res
}

/**
 * The work of the adapter's first Hono layer: sets up the request state,
 * runs the Nest 12 security hooks, which throw to reject the request, and
 * static CORS. Returns the response that ends the request here: the
 * `return503OnClosing` `503` during shutdown, or a static CORS preflight
 * answer. Otherwise returns `undefined` and the request goes on.
 */
export function prepareRequest(
	ctx: Context,
	options: HonoAdapterOptions,
	securityHooks: readonly SecurityRequestHook[],
	controls = NO_CONTROLS
) {
	const state = getRequestState(ctx, options)
	if (securityHooks.length > 0)
		runSecurityHooks(ctx, getNestRequest(ctx.req), securityHooks)
	const { cors } = controls
	// The shutdown 503 also carries the CORS headers, so CORS runs first.
	const isPreflight = cors?.apply(ctx) ?? false
	if (controls.isShuttingDown?.()) {
		// HTTP/2 has no `Connection` header.
		const closeConnection = (state.incoming?.httpVersionMajor ?? 1) < 2
		return finishEarly(
			ctx,
			buildShutdownResponse(ctx, closeConnection) ??
				createShutdownResponse(closeConnection)
		)
	}
	if (isPreflight)
		return finishEarly(ctx, (cors as StaticCors).respondToPreflight(ctx))
}

/**
 * Creates the adapter's first Hono layer, registered for every request before
 * any other middleware. Headers the adapter buffered that no reply took (a
 * Hono handler or mounted Hono app answered) are put on the response once the
 * rest of the chain finished.
 */
export function createRequestLayer(
	options: HonoAdapterOptions,
	securityHooks: readonly SecurityRequestHook[],
	controls = NO_CONTROLS
): MiddlewareHandler {
	return (ctx, next) => {
		const response = prepareRequest(ctx, options, securityHooks, controls)
		if (response) return Promise.resolve(response)
		return next().then(result => {
			flushAdapterHeaders(ctx)
			return result
		})
	}
}

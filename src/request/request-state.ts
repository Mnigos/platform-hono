import type { Context } from 'hono'
import { isAnyPathMatch } from '../helpers/path-matching'
import { getNestHonoRequest, type NestHonoRequest } from '../helpers/request'
import type { HonoAdapterOptions } from '../options'
import { trackContext } from '../response/context-tracking'
import {
	createGetHeaders,
	defineOwnAccessors,
	isAdapterContext,
} from './request-accessors'
import {
	getNodeBindings,
	isTransportFramed,
	type NodeIncoming,
} from './request-headers'
import {
	getExistingState,
	getRequestOn,
	getUrlPathname,
	isOriginalRequest,
	REQUEST_STATE,
	type RequestState,
	type StateCarrier,
	syncRawRequest,
} from './request-state-core'

/**
 * Request state built by a constructor instead of an object literal. V8 can
 * pretenure an object literal's allocation site (allocate it straight in old
 * space) after a burst of surviving objects; a pretenured state then keeps the
 * request's whole context alive until the next full GC, which made Nest 12 on
 * Node.js spend most of its time in GC.
 */
class RequestStateRecord implements RequestState {
	attachedRaw?: Request
	ctx: Context
	incoming?: NodeIncoming
	limitCheckedRaw?: Request
	method: string
	on?: RequestState['on']
	options: HonoAdapterOptions
	pathname: string
	rawRequest: Request
	touched = false

	constructor(ctx: Context, options: HonoAdapterOptions) {
		const rawRequest = ctx.req.raw
		this.ctx = ctx
		this.incoming = getNodeBindings(ctx).incoming
		this.limitCheckedRaw = rawRequest
		this.method = rawRequest.method
		this.options = options
		this.pathname = getUrlPathname(rawRequest.url)
		this.rawRequest = rawRequest
	}
}

/**
 * Returns the request state, creating it on first use. Request fields Nest
 * reads (`headers`, `ip`, `baseUrl`, `on`) are attached once; `ip` and
 * `headers` are computed only when read. `query` lives on the Nest request
 * view (`getNestRequest`), so Hono's `ctx.req.query()` is never shadowed.
 */
export function getRequestState(ctx: Context, options: HonoAdapterOptions) {
	const req = getNestHonoRequest(ctx.req) as NestHonoRequest &
		Partial<StateCarrier>
	const existingState = req[REQUEST_STATE]
	if (existingState) return existingState

	const state: RequestState = new RequestStateRecord(ctx, options)
	req[REQUEST_STATE] = state
	// Adapter-owned contexts inherit these fields, `getHeaders()` and `on`
	// included, from their prototypes.
	const ownsFields = !isAdapterContext(ctx)
	if (ownsFields) defineOwnAccessors(ctx, req, state)
	else if (state.incoming && !options.trustProxy)
		state.ip = state.incoming.socket?.remoteAddress || null
	trackContext(ctx, state)
	if (ownsFields)
		(ctx as Context & { getHeaders?: unknown }).getHeaders =
			createGetHeaders(ctx)
	req.baseUrl = state.pathname
	if (ownsFields) req.on = getRequestOn(state)
	syncRawRequest(state)
	return state
}

/**
 * Whether `skipBodyParserFor` matches the request path, computed once.
 */
export function shouldSkipBodyParser(state: RequestState) {
	const { skipBodyParserFor } = state.options
	state.skipBodyParser ??=
		skipBodyParserFor !== undefined &&
		isAnyPathMatch(state.pathname, skipBodyParserFor)
	return state.skipBodyParser
}

/**
 * Whether the request body is framed by the server (`Content-Length` can be
 * trusted): the transport request is unchanged and came through
 * `@hono/node-server` or `Bun.serve`.
 */
export function hasTrustedFraming(ctx: Context) {
	const state = getExistingState(ctx)
	return (
		state !== undefined && isOriginalRequest(state) && isTransportFramed(ctx)
	)
}

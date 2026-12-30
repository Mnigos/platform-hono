import type { Context } from 'hono'
import { getNestHonoRequest, type NestHonoRequest } from '../helpers/request'
import type { HonoAdapterOptions } from '../options'
import type { ContextTracking } from '../response/context-tracking'
import type { SseBridge } from '../response/sse-bridge'
import {
	getNodeBindings,
	getRequestHeader,
	type NodeIncoming,
	readCurrentHeader,
} from './request-headers'
import {
	createRequestSocketBridge,
	type RequestSocketBridge,
} from './socket-bridge'

export type Listener = (...args: unknown[]) => void

/**
 * Per-request adapter state, computed once and shared by every middleware and
 * route layer instead of being recomputed per layer.
 */
export interface RequestState extends ContextTracking {
	/** The `req.body` the adapter's parser set, to drop on a replaced request. */
	adapterBody?: unknown
	/**
	 * The `req.query` the adapter computed from the URL, to drop on a replaced
	 * request; one middleware assigned is kept.
	 */
	adapterQuery?: object
	/** The `req.rawBody` the adapter's parser set, to drop on a replaced request. */
	adapterRawBody?: Buffer
	/**
	 * The `ctx.req.raw` the state was last attached to. A different one,
	 * also a previous request that already carries the state, is adopted
	 * again.
	 */
	attachedRaw?: Request
	/**
	 * The bytes of a body the body limits read to count it, which the parser
	 * reads instead of reading the body again, or of a body the parser read
	 * itself. Limits that apply to it later are checked against them. Dropped
	 * when middleware replaces `ctx.req.raw`.
	 */
	bufferedBody?: Uint8Array<ArrayBuffer>
	contentType?: string | null
	ctx: Context
	currentRaw?: Request
	/**
	 * Set once the request reached the layer `BodyLayer.createParseLayer()`
	 * returns, after which the default parsers are no longer deferred.
	 */
	deferredParseReached?: boolean
	headers?: Record<string, string>
	headersSource?: Request
	incoming?: NodeIncoming
	ip?: string | null
	/**
	 * The `ctx.req.raw` the body layer last enforced the body limits for; a
	 * different one was installed by middleware and is checked again.
	 */
	limitCheckedRaw?: Request
	method: string
	/** `req.on()`, created on first use (see `getRequestOn`). */
	on?: RequestOn
	options: HonoAdapterOptions
	pathname: string
	pendingRawRequest?: () => Request
	rawRequest: Request
	routeParams?: Record<string, string>
	skipBodyParser?: boolean
	socketBridge?: RequestSocketBridge
	sse?: SseBridge
	sseWaiter?: (response: Response) => void
}

type RequestOn = (event: string, listener: Listener) => unknown

export const REQUEST_STATE = Symbol('platformHonoRequestState')
/** Where the Nest request view keeps `req.query` (see `getNestRequest`). */
export const NEST_QUERY = Symbol('platformHonoNestQuery')
/** Marks a request prototype that carries the `on` and `socket` bridges. */
const BRIDGED_REQUEST = Symbol('platformHonoBridgedRequest')

export interface StateCarrier {
	on?: unknown
	socket?: unknown
	[BRIDGED_REQUEST]?: true
	[REQUEST_STATE]: RequestState
}

/**
 * The request's socket bridge on Node.js, created on first use.
 */
export function getSocketBridge(state: RequestState) {
	const socket = state.incoming?.socket
	if (!socket) return
	state.socketBridge ??= createRequestSocketBridge(socket)
	return state.socketBridge
}

/**
 * Defines a plain own data property, as an assignment would without the
 * accessor in the way.
 */
export function defineValue(target: object, name: string, value: unknown) {
	Object.defineProperty(target, name, {
		configurable: true,
		enumerable: true,
		value,
		writable: true,
	})
}

function requestOn(state: RequestState, event: string, listener: Listener) {
	const { ctx } = state
	const req = getNestHonoRequest(ctx.req)
	const { incoming, outgoing } = getNodeBindings(ctx)
	if (event !== 'close') return incoming ? incoming.on(event, listener) : req

	const socket = getSocketBridge(state)?.socket
	const signal = state.rawRequest.signal
	const sseStream = state.sse?.stream
	let called = false
	const cleanup = () => {
		signal.removeEventListener('abort', invokeListener)
		socket?.removeListener('close', invokeListener)
		sseStream?.removeListener('close', invokeListener)
		outgoing?.removeListener('close', invokeListener)
	}
	const invokeListener = (...args: unknown[]) => {
		if (called) return
		called = true
		cleanup()
		listener(...args)
	}
	if (signal.aborted) queueMicrotask(invokeListener)
	else {
		signal.addEventListener('abort', invokeListener, { once: true })
		socket?.once('close', invokeListener)
		sseStream?.once('close', invokeListener)
		outgoing?.once('close', invokeListener)
	}
	return req
}

/**
 * The `req.on()` of a request. Per-request closures are returned from
 * functions instead of being assigned to a property where they are created:
 * V8 allocates a function literal assigned straight to a property in old
 * space, and such a closure keeps the whole request alive past young GCs
 * (with NestJS 12 on Node.js the server then spent most of its time in full
 * GCs).
 */
function createRequestOn(state: RequestState) {
	const on: RequestOn = (event, listener) => requestOn(state, event, listener)
	return on
}

/** `req.on()` of a request, created on first use. */
export function getRequestOn(state: RequestState) {
	state.on ??= createRequestOn(state)
	return state.on
}

/**
 * `req.on` of the adapter-owned request prototypes: the request's `req.on()`,
 * created when first read, so a request that never reads it allocates none.
 */
export const ON_ACCESSOR = {
	configurable: true,
	enumerable: true,
	get(this: Partial<StateCarrier>) {
		const state = this[REQUEST_STATE]
		return state && getRequestOn(state)
	},
	set(this: StateCarrier, value: unknown) {
		defineValue(this, 'on', value)
	},
} as const satisfies PropertyDescriptor

const LAZY_RAW_ACCESSOR = {
	configurable: true,
	enumerable: true,
	get(this: StateCarrier) {
		return materializeRawRequest(this[REQUEST_STATE])
	},
	set(this: StateCarrier, value: unknown) {
		const state = this[REQUEST_STATE]
		state.pendingRawRequest = undefined
		defineValue(this, 'raw', value)
		syncRawRequest(state)
	},
} as const satisfies PropertyDescriptor

/**
 * Creates the adapter's own unread copy of a read body. It is attached
 * without adopting it as a replacement: it has the request's metadata, so
 * `req.headers` read (and maybe edited) before stays, and the body it was
 * read from already passed the body limits.
 */
function materializeRawRequest(state: RequestState) {
	const { ctx, pendingRawRequest } = state
	const source = getCurrentRequest(state)
	state.pendingRawRequest = undefined
	const rawRequest = pendingRawRequest ? pendingRawRequest() : state.rawRequest
	if (state.headersSource === source) state.headersSource = rawRequest
	defineValue(ctx.req, 'raw', rawRequest)
	attachRawRequest(state, rawRequest)
	state.limitCheckedRaw = rawRequest
	return rawRequest
}

/**
 * Replaces `ctx.req.raw` with a request built on first access, so an unread
 * copy of an already consumed body is only created when something reads it.
 * Until then the request it copies describes the metadata, with any headers
 * middleware edited on it. A body parsed before is kept.
 * Falls back to an immediate replacement outside adapter-managed requests.
 */
export function replaceRawRequest(
	ctx: Context,
	createRawRequest: () => Request
) {
	const state = (
		getNestHonoRequest(ctx.req) as NestHonoRequest & Partial<StateCarrier>
	)[REQUEST_STATE]
	if (!state) {
		ctx.req.raw = createRawRequest()
		return
	}
	if (!state.pendingRawRequest) {
		const source = ctx.req.raw
		state.currentRaw = source === state.rawRequest ? undefined : source
	}
	state.pendingRawRequest = createRawRequest
	Object.defineProperty(ctx.req, 'raw', LAZY_RAW_ACCESSOR)
}

export const SOCKET_ACCESSOR = {
	configurable: true,
	enumerable: true,
	get(this: StateCarrier) {
		return getSocketBridge(this[REQUEST_STATE])?.socket
	},
	set(this: StateCarrier, value: unknown) {
		defineValue(this, 'socket', value)
	},
} as const satisfies PropertyDescriptor

/**
 * Returns the path of an already serialized request URL without parsing it
 * again with `new URL()`.
 */
export function getUrlPathname(url: string) {
	const start = url.indexOf('/', url.indexOf(':') + 3)
	if (start === -1) return '/'
	let end = start
	while (end < url.length) {
		const charCode = url.charCodeAt(end)
		if (charCode === 63 || charCode === 35) break
		end += 1
	}
	return url.slice(start, end)
}

/**
 * The request Nest-facing metadata describes: the replacement installed by
 * middleware, or the server's request. The adapter's own unread copy of a
 * read body has the same headers, so it is not materialized for this.
 */
export function getCurrentRequest(state: RequestState) {
	if (state.pendingRawRequest) return state.currentRaw ?? state.rawRequest
	return state.ctx.req.raw
}

/**
 * Recomputes request metadata after `ctx.req.raw` was replaced, for example
 * by middleware that rewrites the URL. A body the adapter parsed from the
 * previous request no longer describes this one and is dropped, so it is
 * parsed again from the replacement. The same goes for a body Hono cached when
 * middleware read it with `ctx.req.json()` and the like, unless the
 * replacement itself was read: the cache may then hold its only copy. The
 * original transport request stays in `state.rawRequest` for runtime APIs such
 * as Bun's `requestIP()`.
 */
function adoptReplacedRequest(state: RequestState, rawRequest: Request) {
	state.currentRaw = rawRequest === state.rawRequest ? undefined : rawRequest
	state.contentType = undefined
	state.method = rawRequest.method
	state.pathname = getUrlPathname(rawRequest.url)
	state.skipBodyParser = undefined
	if (!rawRequest.bodyUsed) state.ctx.req.bodyCache = {}
	const req = getNestHonoRequest(state.ctx.req)
	req.baseUrl = state.pathname
	if (state.adapterBody !== undefined && req.body === state.adapterBody)
		req.body = undefined
	if (
		state.adapterRawBody !== undefined &&
		req.rawBody === state.adapterRawBody
	)
		req.rawBody = undefined
	state.adapterBody = undefined
	state.adapterRawBody = undefined
	state.bufferedBody = undefined
	// `req.query` and, behind a trusted proxy, `req.ip` describe the previous
	// request: they are computed again from this one when read. Values
	// middleware assigned are own properties the adapter never computed, and
	// stay.
	const carrier = state.ctx.req as Context['req'] & { [NEST_QUERY]?: unknown }
	if (
		state.adapterQuery !== undefined &&
		carrier[NEST_QUERY] === state.adapterQuery
	)
		carrier[NEST_QUERY] = undefined
	state.adapterQuery = undefined
	if (state.options.trustProxy) state.ip = undefined
}

function attachRawRequest(
	state: RequestState,
	rawRequest: Request & Partial<StateCarrier>
) {
	state.attachedRaw = rawRequest
	rawRequest[REQUEST_STATE] = state
	if (rawRequest[BRIDGED_REQUEST]) return
	rawRequest.on = getRequestOn(state)
	if (state.incoming?.socket && !rawRequest.socket)
		Object.defineProperty(rawRequest, 'socket', SOCKET_ACCESSOR)
}

/**
 * A prototype for the raw requests the Node.js fast path creates, in front of
 * `@hono/node-server`'s: it carries the `req.on()` and lazy `req.socket`
 * bridges other raw requests get as own properties when attached, so
 * attaching one only stores the state.
 */
export function createBridgedRequestPrototype(requestPrototype: object) {
	return Object.create(requestPrototype, {
		[BRIDGED_REQUEST]: { value: true },
		on: ON_ACCESSOR,
		socket: SOCKET_ACCESSOR,
	}) as object
}

/**
 * Attaches the Nest `req.on()` bridge and, on Node.js, the lazy socket bridge
 * to the current raw request. Call it again after `ctx.req.raw` is replaced.
 */
export function syncRawRequest(state: RequestState) {
	if (state.pendingRawRequest) return
	const rawRequest = state.ctx.req.raw as Request & Partial<StateCarrier>
	const { attachedRaw } = state
	if (rawRequest === attachedRaw) return
	// Compared with the request attached last, not by the state a request
	// carries: middleware can restore an earlier request after a swap.
	if (attachedRaw !== undefined || rawRequest !== state.rawRequest)
		adoptReplacedRequest(state, rawRequest)
	attachRawRequest(state, rawRequest)
}

/**
 * Whether middleware installed a `ctx.req.raw` the body layer has not
 * enforced the body limits for. Never materializes the adapter's lazy copy of
 * a parsed body, so the common path stays synchronous.
 */
export function hasUncheckedRawRequest(state: RequestState) {
	return !state.pendingRawRequest && state.limitCheckedRaw !== state.ctx.req.raw
}

/**
 * The state of an adapter-managed request, if there is one.
 */
export function getExistingState(ctx: Context) {
	return (
		getNestHonoRequest(ctx.req) as NestHonoRequest & Partial<StateCarrier>
	)[REQUEST_STATE]
}

/**
 * Whether `ctx.req.raw` is still the request the server received. Requests
 * replaced by middleware (or created by the adapter after parsing) were never
 * framed by the runtime, so their bodies must be counted.
 */
export function isOriginalRequest(state: RequestState) {
	return !state.pendingRawRequest && state.ctx.req.raw === state.rawRequest
}

/** Reads a header of the current request (see `readCurrentHeader`). */
export function getCurrentRequestHeader(ctx: Context, name: string) {
	const state = getExistingState(ctx)
	return state ? readCurrentHeader(state, name) : getRequestHeader(ctx, name)
}

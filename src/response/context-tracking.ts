import { validateHeaderName, validateHeaderValue } from 'node:http'
import type { Context } from 'hono'
import { cancelSupersededBody } from './superseded-body'
import {
	applyBufferedDefaults,
	copyResponse,
	mergeContextHeaders,
	mergeVary,
} from './vary'

const CONTEXT_TRACKING = Symbol('platformHonoContextTracking')
export const FINALIZED_RESPONSE = Symbol('platformHonoFinalizedResponse')

/**
 * The response stored on a context and the response it was built from.
 * Per-request records are built by constructors, not object literals, so V8
 * cannot pretenure them (see `RequestStateRecord`).
 */
export class FinalizedResponse {
	response: Response
	source: Response

	constructor(response: Response, source: Response) {
		this.response = response
		this.source = source
	}
}

/**
 * Records whether anything could have changed the Hono response state
 * (`ctx.header()`, `ctx.res`) before the reply, and the status set through
 * `ctx.status()`. While untouched, replies can be built directly from the
 * body and status instead of through Hono's response merging.
 */
export interface ContextTracking {
	/**
	 * Headers the adapter wrote while the context was untouched (security
	 * hooks, `setHeader()`, `appendHeader()`), in the order written. They
	 * move into Hono's header store on the first touch, or onto the reply
	 * when nothing touches the context, and the list is cleared then.
	 */
	adapterHeaders?: AdapterHeader[]
	/**
	 * `Vary` tokens the response must keep (static CORS): a `Vary` the
	 * adapter buffers later is merged with them, and they are added back to
	 * the final response once its headers left the buffer (`varyDrained`).
	 */
	requiredVary?: string
	/**
	 * Set when `ctx.res` was assigned `undefined`, Hono's way to replace the
	 * response without merging the context's headers into the next one.
	 */
	responseCleared?: boolean
	statusCode?: number
	/** The response `ctx.res = undefined` cleared, until the next one is set. */
	superseded?: Response
	touched: boolean
	/**
	 * Set when headers buffered with `requiredVary` moved into Hono's store
	 * or were dropped, where a later `ctx.header('Vary')` can replace them.
	 */
	varyDrained?: boolean
}

/**
 * One header the adapter wrote while the context was untouched: a `set`, or
 * an `append` (`append: true`). A removal drops the earlier entries of the
 * name instead of being recorded, because Hono's store is still empty then.
 * Built by a constructor (see `RequestStateRecord`).
 */
export class AdapterHeader {
	append: boolean
	/** Lowercase. */
	name: string
	value: string

	constructor(name: string, value: string, append: boolean) {
		this.append = append
		this.name = name
		this.value = value
	}
}

interface TrackedContext extends Context {
	[CONTEXT_TRACKING]?: ContextTracking
	/** The reply stored last, until `ctx.res = undefined` clears it. */
	[FINALIZED_RESPONSE]?: FinalizedResponse
}

let responseDescriptor: PropertyDescriptor | undefined

function getResponseDescriptor(ctx: Context) {
	responseDescriptor ??= Object.getOwnPropertyDescriptor(
		Object.getPrototypeOf(ctx),
		'res'
	)
	return responseDescriptor as PropertyDescriptor
}

/**
 * Marks a context touched. Headers the adapter buffered while it was
 * untouched move into Hono's store first, in the order they were written,
 * so later `ctx.header()` calls and reads see them. When the context already
 * holds a response (a handler returned `ctx.text()` and middleware reads
 * `ctx.res` after `await next()`), they are merged into a copy of it as
 * defaults instead, since `ctx.header()` would overwrite the handler's own
 * headers, cookies and `Vary`.
 */
function touch(ctx: Context, tracking: ContextTracking) {
	if (tracking.touched) return
	tracking.touched = true
	const headers = tracking.adapterHeaders
	if (!headers) return
	tracking.adapterHeaders = undefined
	if (tracking.requiredVary) tracking.varyDrained = true
	if (ctx.finalized) return storeWithDefaults(ctx, headers)
	for (const { append, name, value } of headers)
		ctx.header(name, value, append ? APPEND : undefined)
}

function storeWithDefaults(ctx: Context, buffered: readonly AdapterHeader[]) {
	const response = ctx.res
	const headers = new Headers(response.headers)
	applyBufferedDefaults(headers, buffered)
	replaceResponseHeaders(ctx, response, headers)
}

/**
 * Stores a copy of the context's `response` with `headers` in its place, as
 * it is, and returns the copy. The body moves to the copy, so it is not
 * cancelled as a superseded one, and a finalized reply stays finalized as the
 * copy. A response an earlier `ctx.res = undefined` cleared is still cancelled.
 */
export function replaceResponseHeaders(
	ctx: Context,
	response: Response,
	headers: Headers
) {
	const copy = copyResponse(response, headers)
	const tracked = ctx as TrackedContext
	const finalized = tracked[FINALIZED_RESPONSE]
	ctx.res = undefined
	const tracking = tracked[CONTEXT_TRACKING]
	if (tracking?.superseded === response) tracking.superseded = undefined
	ctx.res = copy
	if (finalized?.response === response) finalized.response = copy
	tracked[FINALIZED_RESPONSE] = finalized
	return copy
}

const APPEND = { append: true }

type ResponseGetter = (this: Context) => Response
type ResponseSetter = (this: Context, value: Response | undefined) => void

/**
 * A copy of `response` with the context headers merged in. The response is
 * never changed in place: it may be shared between requests, or have
 * immutable headers (`Response.redirect()`, a `fetch()` response).
 */
function withContextHeaders(response: Response, context: Headers) {
	const headers = new Headers(response.headers)
	mergeContextHeaders(headers, context)
	return copyResponse(response, headers)
}

/**
 * Hono's `res` setter for a tracked context. Hono drops the headers prepared
 * with `ctx.header()` when nothing read `ctx.res` before, and otherwise lets
 * them overwrite the response's own, replacing its cookies and `Vary`. Once
 * the context was touched or holds a response, its headers are merged into
 * the assigned response here instead, as defaults (see
 * `mergeContextHeaders`). After `ctx.res = undefined` the next response is
 * stored as it is, as Hono does, and headers still buffered are dropped, so
 * they do not reappear on the replacement. The finalized reply is forgotten
 * too, so an empty reply afterwards does not send it again. The adapter's own resets take the
 * buffer first (see `finalizeResponse`). The unread body of a replaced
 * response is cancelled, unless the new response reuses it.
 */
function setResponse(
	ctx: TrackedContext,
	value: Response | undefined,
	get: ResponseGetter,
	set: ResponseSetter
) {
	const tracking = ctx[CONTEXT_TRACKING]
	if (!tracking) return set.call(ctx, value)
	if (value === undefined) {
		if (ctx.finalized && !tracking.responseCleared)
			tracking.superseded = get.call(ctx)
		tracking.responseCleared = true
		if (tracking.adapterHeaders && tracking.requiredVary)
			tracking.varyDrained = true
		tracking.adapterHeaders = undefined
		ctx[FINALIZED_RESPONSE] = undefined
		return set.call(ctx, value)
	}
	if (tracking.responseCleared) {
		const { superseded } = tracking
		tracking.responseCleared = false
		tracking.superseded = undefined
		if (superseded && value instanceof Response)
			cancelSupersededBody(superseded, value)
		return set.call(ctx, value)
	}
	if (!(value instanceof Response && (tracking.touched || ctx.finalized)))
		return set.call(ctx, value)
	const previous = get.call(ctx)
	cancelSupersededBody(previous, value)
	set.call(ctx, undefined)
	set.call(
		ctx,
		previous === value ? value : withContextHeaders(value, previous.headers)
	)
}

const RESPONSE_ACCESSOR = {
	configurable: true,
	enumerable: false,
	get(this: TrackedContext) {
		const tracking = this[CONTEXT_TRACKING]
		if (tracking) touch(this, tracking)
		return getResponseDescriptor(this).get?.call(this)
	},
	set(this: TrackedContext, value: Response | undefined) {
		const { get, set } = getResponseDescriptor(this)
		setResponse(this, value, get as ResponseGetter, set as ResponseSetter)
	},
} as const satisfies PropertyDescriptor

/**
 * Observes reads of `ctx.res` through an own accessor on the context.
 */
export function observeResponseReads(ctx: Context) {
	Object.defineProperty(ctx, 'res', RESPONSE_ACCESSOR)
}

/**
 * `ctx.res` for an adapter-owned Context prototype: Hono's accessor from
 * `honoPrototype`, recording reads like the own accessor of other contexts.
 */
export function createResponseReadsDescriptor(
	honoPrototype: object
): PropertyDescriptor {
	const { get, set } = Object.getOwnPropertyDescriptor(
		honoPrototype,
		'res'
	) as PropertyDescriptor
	return {
		configurable: true,
		enumerable: false,
		get(this: TrackedContext) {
			const tracking = this[CONTEXT_TRACKING]
			if (tracking) touch(this, tracking)
			return get?.call(this)
		},
		set(this: TrackedContext, value: Response | undefined) {
			setResponse(this, value, get as ResponseGetter, set as ResponseSetter)
		},
	}
}

/**
 * `ctx.header()` that records the call. Per-request closures are returned from
 * functions instead of being assigned to a property where they are created:
 * V8 allocates a function literal assigned straight to a property in old
 * space, and such a closure keeps the whole request alive past young GCs.
 */
function trackHeaderCalls(
	ctx: Context,
	tracking: ContextTracking,
	header: Context['header']
) {
	return ((...args: Parameters<Context['header']>) => {
		touch(ctx, tracking)
		return header(...args)
	}) as Context['header']
}

/** `ctx.status()` that records the status (see `trackHeaderCalls`). */
function trackStatusCalls(
	tracking: ContextTracking,
	status: Context['status']
) {
	return ((statusCode: Parameters<Context['status']>[0]) => {
		tracking.statusCode = statusCode
		status(statusCode)
	}) as Context['status']
}

/**
 * Starts tracking a context: wraps `ctx.header()` and `ctx.status()`. Reads
 * of `ctx.res` are observed by `observeResponseReads()` or the adapter-owned
 * Context prototype. `tracking` is usually the request state, so no separate
 * object is allocated per request.
 */
export function trackContext(ctx: Context, tracking: ContextTracking) {
	const trackedContext = ctx as TrackedContext
	tracking.touched = false
	trackedContext[CONTEXT_TRACKING] = tracking
	const { header, status } = ctx
	ctx.header = trackHeaderCalls(ctx, tracking, header)
	ctx.status = trackStatusCalls(tracking, status)
	return tracking
}

/** The tracking of a context, if the adapter tracks it. */
export function getContextTracking(ctx: Context) {
	return (ctx as TrackedContext)[CONTEXT_TRACKING]
}

/** Whether the adapter tracks a context (see `trackContext()`). */
export function isTrackedContext(ctx: Context) {
	return (ctx as TrackedContext)[CONTEXT_TRACKING] !== undefined
}

/**
 * Returns the tracking of a context while its response state is untouched.
 */
export function getUntouchedTracking(ctx: Context) {
	const tracking = (ctx as TrackedContext)[CONTEXT_TRACKING]
	if (!tracking || tracking.touched || ctx.finalized) return
	return tracking
}

function removeBufferedHeader(headers: AdapterHeader[], name: string) {
	let kept = 0
	for (const header of headers)
		if (header.name !== name) headers[kept++] = header
	headers.length = kept
}

/**
 * Records a header the adapter writes (`value` `undefined` removes it) while
 * the context is untouched and returns `true`, or returns `false`, without
 * recording anything, once it was touched: the caller then writes to Hono's
 * store itself. An invalid name or value throws here, in the handler or hook
 * that wrote it, as writing to `Headers` would: buffered, it would only fail
 * when the finished response is sent, past Nest's exception filters.
 */
export function bufferAdapterHeader(
	ctx: Context,
	name: string,
	value: string | undefined,
	append = false
) {
	if (value !== undefined) {
		validateHeaderName(name)
		validateHeaderValue(name, value)
	}
	const tracking = getUntouchedTracking(ctx)
	if (!tracking) return false
	const key = name.toLowerCase()
	let headers = tracking.adapterHeaders
	if (headers && !append) removeBufferedHeader(headers, key)
	// A replaced `Vary` keeps the tokens static CORS requires.
	const stored =
		key === 'vary' && !append && tracking.requiredVary
			? mergeVary(tracking.requiredVary, value)
			: value
	if (stored !== undefined) {
		headers ??= []
		headers.push(new AdapterHeader(key, stored, append))
	}
	tracking.adapterHeaders = headers?.length ? headers : undefined
	return true
}

/**
 * Writes a header for the adapter: buffered while the context is untouched,
 * otherwise through `ctx.header()`.
 */
export function writeAdapterHeader(
	ctx: Context,
	name: string,
	value: string | undefined
) {
	if (!bufferAdapterHeader(ctx, name, value)) ctx.header(name, value)
}

/**
 * Adds `Vary` tokens the response has to keep whatever sets `Vary` later
 * (see `ContextTracking.requiredVary`).
 */
export function requireVary(ctx: Context, value: string) {
	const tracking = (ctx as TrackedContext)[CONTEXT_TRACKING]
	if (tracking) tracking.requiredVary = mergeVary(tracking.requiredVary, value)
	if (bufferAdapterHeader(ctx, 'vary', value, true)) return
	if (tracking) tracking.varyDrained = true
	ctx.header('Vary', mergeVary(ctx.res.headers.get('vary'), value))
}

/**
 * Takes the headers buffered while the context stayed untouched, for a reply
 * built without Hono's store, and clears them.
 */
export function takeAdapterHeaders(ctx: Context) {
	const tracking = (ctx as TrackedContext)[CONTEXT_TRACKING]
	if (!tracking || tracking.touched) return
	const headers = tracking.adapterHeaders
	tracking.adapterHeaders = undefined
	return headers
}

/**
 * The value of a header buffered while the context is untouched; `null` when
 * none is, or the context was touched.
 */
export function getBufferedHeader(ctx: Context, name: string) {
	const headers = getUntouchedTracking(ctx)?.adapterHeaders
	if (!headers) return null
	const key = name.toLowerCase()
	let value: string | null = null
	for (const header of headers)
		if (header.name === key)
			value = value === null ? header.value : `${value}, ${header.value}`
	return value
}

/**
 * Moves the buffered headers into Hono's store now, as the first touch
 * would, so a handler that reads them, such as Hono's `onError`, sees them.
 */
export function drainAdapterHeaders(ctx: Context) {
	const tracking = (ctx as TrackedContext)[CONTEXT_TRACKING]
	if (tracking?.adapterHeaders) touch(ctx, tracking)
}

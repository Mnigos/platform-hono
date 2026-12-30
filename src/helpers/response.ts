import { Readable } from 'node:stream'
import { StreamableFile } from '@nestjs/common'
import type { Context } from 'hono'
import { applyAdapterHeaders } from '../response/adapter-headers'
import {
	drainAdapterHeaders,
	getBufferedHeader,
	getContextTracking,
	isTrackedContext,
	replaceResponseHeaders,
	takeAdapterHeaders,
} from '../response/context-tracking'
import { buildDirectResponse } from '../response/direct-response'
import {
	createFetchResponse,
	createNodeStreamResponse,
	createStreamableFileResponse,
	createStreamResponse,
	getClientSocket,
} from '../response/stream-response'
import { cancelSupersededBody } from '../response/superseded-body'
import { withLightweightResponse } from '../server/node-response'

/**
 * The response stored on a context and the response it was built from.
 * Per-request records are built by constructors, not object literals, so V8
 * cannot pretenure them (see `RequestStateRecord`).
 */
class FinalizedResponse {
	response: Response
	source: Response

	constructor(response: Response, source: Response) {
		this.response = response
		this.source = source
	}
}

const FINALIZED_RESPONSE = Symbol('platformHonoFinalizedResponse')
const FINALIZE_LISTENERS = Symbol('platformHonoFinalizeListeners')

interface FinalizableContext extends Context {
	[FINALIZED_RESPONSE]?: FinalizedResponse
	[FINALIZE_LISTENERS]?: Set<() => void>
}

/**
 * Registers a listener called when a response is finalized on the Hono
 * context and returns a function that removes it.
 */
export function onResponseFinalized(ctx: Context, listener: () => void) {
	const finalizable = ctx as FinalizableContext
	const listeners = finalizable[FINALIZE_LISTENERS] ?? new Set()
	listeners.add(listener)
	finalizable[FINALIZE_LISTENERS] = listeners
	return () => listeners.delete(listener)
}

/** Reads `ctx.res`, so Hono creates it from the prepared headers. */
function materializeContextResponse(ctx: Context) {
	return ctx.res
}

/**
 * Stores a response built elsewhere (a native `Response`, a fetch body, a
 * static file) on the context, merging the headers set with `ctx.header()`
 * into it. On a tracked context the adapter's `res` setter merges them as
 * defaults (see `mergeContextHeaders`). Elsewhere `ctx.res` is read first, so
 * Hono's setter merges the headers prepared with `ctx.header()` instead of
 * dropping them.
 */
function storeForeignResponse(ctx: Context, response: Response) {
	if (!isTrackedContext(ctx)) materializeContextResponse(ctx)
	ctx.res = response
	return ctx.res
}

/**
 * Stores the Fetch response on the Hono context and returns it for Hono's
 * middleware pipeline. Pass `includesContextHeaders` for responses built with
 * `ctx.body()`/`ctx.newResponse()`, which already carry the context headers,
 * so Hono does not copy the response to merge the same headers again. Other
 * responses (a native `Response`, a fetch body) are merged with the headers
 * set with `ctx.header()`. Headers the adapter buffered while the context
 * stayed untouched are applied once, as defaults (see `applyAdapterHeaders`).
 */
export function finalizeResponse(
	ctx: Context,
	response: Response,
	includesContextHeaders = false
) {
	const finalizable = ctx as FinalizableContext
	const finalized = finalizable[FINALIZED_RESPONSE]
	if (
		ctx.finalized &&
		(finalized?.response === response || finalized?.source === response)
	) {
		return finalized.response
	}

	const buffered = takeAdapterHeaders(ctx)
	let contextResponse: Response
	if (includesContextHeaders) {
		ctx.res = undefined
		ctx.res = response
		contextResponse = ctx.res
	} else contextResponse = storeForeignResponse(ctx, response)
	if (buffered)
		contextResponse = applyAdapterHeaders(
			ctx,
			contextResponse,
			buffered,
			includesContextHeaders
		)
	if (finalized && finalized.response !== contextResponse)
		cancelSupersededBody(finalized.response, contextResponse)
	finalizable[FINALIZED_RESPONSE] = new FinalizedResponse(
		contextResponse,
		response
	)
	const listeners = finalizable[FINALIZE_LISTENERS]
	if (listeners) for (const listener of listeners) listener()
	return contextResponse
}

export function isJsonContentType(contentType: string | null) {
	if (contentType === null) return false
	if (contentType === 'application/json') return true
	const mediaType = contentType?.split(';', 1)[0]?.trim().toLowerCase()
	return mediaType === 'application/json' || mediaType?.endsWith('+json')
}

class BuiltResponse {
	includesContextHeaders: boolean
	response: Response

	constructor(includesContextHeaders: boolean, response: Response) {
		this.includesContextHeaders = includesContextHeaders
		this.response = response
	}
}

const fromContext = (response: Response) => new BuiltResponse(true, response)

const fromElsewhere = (response: Response) => new BuiltResponse(false, response)

function buildResponse(ctx: Context, body?: unknown): BuiltResponse {
	// Checked first: buffered headers stay defaults under a foreign
	// response's own (see `applyAdapterHeaders`).
	if (body instanceof Response)
		return fromElsewhere(createFetchResponse(ctx, body))
	// A buffered Content-Type decides how the body is serialized, so the
	// buffer moves into Hono's store first, as on a `ctx.res` read.
	if (getBufferedHeader(ctx, 'content-type') !== null) drainAdapterHeaders(ctx)

	if (body instanceof StreamableFile)
		return fromContext(createStreamableFileResponse(ctx, body))

	if (body instanceof Readable)
		return fromContext(createNodeStreamResponse(ctx, body))

	if (body instanceof ReadableStream)
		return fromContext(createStreamResponse(ctx, body))

	const finalized = (ctx as FinalizableContext)[FINALIZED_RESPONSE]
	if (body === undefined && finalized) return fromElsewhere(finalized.response)

	// A finalized response without a body (a redirect, a `204`) is a reply too,
	// such as one of a mounted Hono route behind `app.use()` middleware. After
	// `ctx.res = undefined` the context stays finalized without a response, so
	// the empty reply is built from the context's status.
	if (
		body === undefined &&
		((ctx.finalized && !getContextTracking(ctx)?.responseCleared) ||
			(ctx.res && ctx.res.body !== null))
	)
		return fromElsewhere(ctx.res)

	const directResponse = buildDirectResponse(
		ctx,
		body,
		contextsWithHeaders.has(ctx)
	)
	if (directResponse) return fromContext(directResponse)

	if (typeof body === 'object' && !(body instanceof Buffer))
		return fromContext(createJsonResponse(ctx, body))
	if (body instanceof Buffer)
		return fromContext(createBufferResponse(ctx, body))

	return fromContext(
		withNodeResponse(ctx, () =>
			body === undefined
				? ctx.newResponse(null)
				: ctx.body(body as unknown as string)
		)
	)
}

function createBufferResponse(ctx: Context, body: Buffer) {
	const responseContentType = ctx.res.headers.get('Content-Type')
	if (!responseContentType || responseContentType.startsWith('text/plain'))
		ctx.res.headers.set('Content-Type', 'application/octet-stream')
	return withNodeResponse(ctx, () => ctx.body(body as unknown as string))
}

const contextsWithHeaders = new WeakSet<Context>()

/**
 * Writes a header set through the adapter once the context was touched, and
 * records it, so object replies read the `Content-Type` before serializing
 * instead of after. A finalized response is never changed in place: a raw
 * Hono handler may return one shared between requests, or one with immutable
 * headers (`Response.redirect()`). A copy with the header replaces it. Once
 * its body is being sent it cannot be copied, and its headers are already on
 * their way, so a late write (a timer, a callback nothing awaited) is ignored.
 */
export function writeResponseHeader(
	ctx: Context,
	name: string,
	value: string,
	append: boolean
) {
	contextsWithHeaders.add(ctx)
	const response = ctx.res
	if (ctx.finalized && (response.bodyUsed || response.body?.locked)) return
	const headers = ctx.finalized
		? new Headers(response.headers)
		: response.headers
	if (append) headers.append(name, value)
	else headers.set(name, value)
	if (!ctx.finalized) return
	const copy = replaceResponseHeaders(ctx, response, headers)
	const finalized = (ctx as FinalizableContext)[FINALIZED_RESPONSE]
	if (finalized?.response === response) finalized.response = copy
}

function usesJsonBody(contentType: string | null) {
	return (
		contentType === null ||
		contentType.startsWith('text/plain') ||
		isJsonContentType(contentType)
	)
}

function createPlainResponse(ctx: Context, body: object | null) {
	return withNodeResponse(ctx, () => ctx.body(body as unknown as string))
}

function createSerializedResponse(ctx: Context, json: string) {
	const response = withNodeResponse(ctx, () => ctx.newResponse(json))
	const contentType = response.headers.get('Content-Type')
	if (contentType === null || contentType.startsWith('text/plain'))
		response.headers.set('Content-Type', 'application/json')
	return response
}

/**
 * Serializes object bodies (and `null`) as JSON. A missing or `text/plain`
 * type becomes `application/json`, JSON types are kept, and any other
 * explicit type keeps the plain body conversion. When headers were set
 * through the adapter, the type is checked before serializing; otherwise the
 * type is read from the built response, which avoids materializing
 * `ctx.res`, and a serialization error falls back to the type check.
 */
function createJsonResponse(ctx: Context, body: object | null) {
	if (contextsWithHeaders.has(ctx)) {
		if (!usesJsonBody(ctx.res.headers.get('Content-Type')))
			return createPlainResponse(ctx, body)
		return createSerializedResponse(ctx, JSON.stringify(body))
	}

	let json: string
	try {
		json = JSON.stringify(body)
	} catch (error) {
		if (usesJsonBody(ctx.res.headers.get('Content-Type'))) throw error
		return createPlainResponse(ctx, body)
	}
	const response = createSerializedResponse(ctx, json)
	if (usesJsonBody(response.headers.get('Content-Type'))) return response
	return createPlainResponse(ctx, body)
}

function withNodeResponse(ctx: Context, build: () => Response) {
	return getClientSocket(ctx) ? withLightweightResponse(build) : build()
}

/**
 * Converts Nest reply bodies into Hono responses while preserving already-built
 * responses and inferring JSON/binary content types when Nest has not set one.
 */
export function createResponse(ctx: Context, body?: unknown) {
	return buildResponse(ctx, body).response
}

/**
 * Builds and stores the final Hono response in one step for handlers that need
 * to return the response immediately.
 */
export function getFinalizedResponse(ctx: Context, body?: unknown) {
	const finalized = (ctx as FinalizableContext)[FINALIZED_RESPONSE]
	if (body === undefined && finalized && ctx.finalized)
		return finalized.response
	const { includesContextHeaders, response } = buildResponse(ctx, body)
	return finalizeResponse(ctx, response, includesContextHeaders)
}

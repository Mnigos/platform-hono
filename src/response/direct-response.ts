import type { Context } from 'hono'
import { getLightweightResponse } from '../server/node-response'
import { AdapterHeader, getUntouchedTracking } from './context-tracking'
import { getClientSocket } from './stream-response'
import { mergeVary } from './vary'

/**
 * `Content-Type` of direct JSON replies built with the native `Response`,
 * which copies init headers, so one `Headers` instance serves every reply and
 * spares converting a header object per reply.
 */
const JSON_HEADERS = new Headers({ 'content-type': 'application/json' })
/** `ResponseInit` of a direct reply, kept by `@hono/node-server`'s response. */
class DirectResponseInit implements ResponseInit {
	headers?: ResponseInit['headers']
	status: number
	statusText?: string

	constructor(
		status: number,
		headers?: ResponseInit['headers'],
		statusText?: string
	) {
		this.headers = headers
		this.status = status
		if (statusText !== undefined) this.statusText = statusText
	}
}

const TEXT_CONTENT_TYPE = 'text/plain; charset=UTF-8'

type DirectHeaders = Record<string, string> | [string, string][]

/**
 * The init headers of a direct reply with headers the adapter buffered: a
 * plain object, or `[name, value]` pairs when a name repeats (several
 * `Set-Cookie`), which a plain object or `Headers` would join with commas.
 * `contentType` is the reply's own type; a buffered one never reaches here
 * (see `buildResponse`).
 */
function createDirectHeaders(
	buffered: readonly AdapterHeader[],
	contentType: string | undefined
): DirectHeaders {
	const headers: Record<string, string> = Object.create(Object.prototype)
	for (const { name, value } of buffered) {
		if (name === 'vary') headers.vary = mergeVary(headers.vary, value)
		else if (name in headers) return createHeaderPairs(buffered, contentType)
		else headers[name] = value
	}
	if (contentType) headers['content-type'] = contentType
	return headers
}

/**
 * The pairs of `createDirectHeaders()`: every buffered header in order, with
 * the `Vary` values merged into the first `Vary` pair, so tokens are not
 * repeated across lines.
 */
function createHeaderPairs(
	buffered: readonly AdapterHeader[],
	contentType: string | undefined
) {
	const pairs: [string, string][] = []
	let vary: [string, string] | undefined
	for (const { name, value } of buffered) {
		if (name !== 'vary') pairs.push([name, value])
		else if (vary) vary[1] = mergeVary(vary[1], value)
		else {
			vary = [name, mergeVary(value)]
			pairs.push(vary)
		}
	}
	if (contentType) pairs.push(['content-type', contentType])
	return pairs
}

/**
 * The type of a direct reply with buffered headers. Node.js writes a plain
 * header object without adding a default type, the native `Response` adds
 * its own for a string.
 */
function getDirectContentType(isJson: boolean, isNativeResponse: boolean) {
	if (isJson) return 'application/json'
	return isNativeResponse ? undefined : TEXT_CONTENT_TYPE
}

/**
 * Builds string and JSON replies directly while no middleware or handler has
 * touched the Hono response state, which gives the same response as Hono's
 * `ctx.body()`/`ctx.newResponse()` without merging empty header sets. On
 * Node.js the plain header object lets `@hono/node-server` write the head
 * without converting a `Headers` instance. The header object is created per
 * response because `@hono/node-server` adds `Content-Length` to it; the
 * native `Response` (Bun, direct `hono.fetch()` calls) copies the shared
 * `JSON_HEADERS` instead. Headers the adapter buffered (security hooks) are
 * written into the reply's own headers.
 */
export function buildDirectResponse(
	ctx: Context,
	body: unknown,
	headersSetThroughAdapter: boolean
) {
	const isJson = typeof body === 'object' && !(body instanceof Buffer)
	if (!(isJson || typeof body === 'string')) return
	const tracking = getUntouchedTracking(ctx)
	if (!tracking || headersSetThroughAdapter) return
	const ResponseClass = getClientSocket(ctx)
		? getLightweightResponse()
		: Response
	const status = tracking.statusCode ?? 200
	const buffered = tracking.adapterHeaders
	if (buffered) {
		// The buffer is cleared only once the reply exists: a serialization
		// error or a status the Response rejects (a body with 204) keeps it
		// for the error reply.
		const response = new ResponseClass(
			isJson ? JSON.stringify(body) : (body as string),
			new DirectResponseInit(
				status,
				createDirectHeaders(
					buffered,
					getDirectContentType(isJson, ResponseClass === Response)
				)
			)
		)
		tracking.adapterHeaders = undefined
		return response
	}
	if (!isJson)
		return new ResponseClass(body as string, new DirectResponseInit(status))
	if (ResponseClass === Response)
		return new Response(
			JSON.stringify(body),
			new DirectResponseInit(status, JSON_HEADERS)
		)
	const headers: Record<string, string> = Object.create(Object.prototype)
	headers['content-type'] = 'application/json'
	return new ResponseClass(
		JSON.stringify(body),
		new DirectResponseInit(status, headers)
	)
}

/** Headers a bodiless reply drops, as Hono's CORS preflight does. */
function isBodyHeader({ name }: AdapterHeader) {
	return name === 'content-type' || name === 'content-length'
}

const SHUTDOWN_BODY = 'Service Unavailable'
const CLOSE_CONNECTION = new AdapterHeader('connection', 'close', false)

/**
 * Builds the `return503OnClosing` `503` from the headers the adapter
 * buffered, with `Connection: close` unless `closeConnection` is `false`
 * (HTTP/2, which has no such header), the same way `buildEmptyResponse()`
 * builds a preflight, so the Node.js fast path writes it directly. Returns
 * `undefined` for a context something touched already.
 */
export function buildShutdownResponse(ctx: Context, closeConnection: boolean) {
	const tracking = getUntouchedTracking(ctx)
	if (!tracking) return
	const buffered: AdapterHeader[] = closeConnection ? [CLOSE_CONNECTION] : []
	for (const header of tracking.adapterHeaders ?? [])
		if (!(isBodyHeader(header) || header.name === 'connection'))
			buffered.push(header)
	tracking.adapterHeaders = undefined
	const ResponseClass = getClientSocket(ctx)
		? getLightweightResponse()
		: Response
	const contentType = ResponseClass === Response ? undefined : TEXT_CONTENT_TYPE
	return new ResponseClass(
		SHUTDOWN_BODY,
		new DirectResponseInit(
			503,
			buffered.length || contentType
				? createDirectHeaders(buffered, contentType)
				: undefined
		)
	)
}

/**
 * Builds a reply without a body (a CORS preflight) from the headers the
 * adapter buffered, without `Content-Type` or `Content-Length`, like
 * `buildDirectResponse` does for string replies, so the Node.js fast path
 * writes it directly. A context something touched already gets the reply
 * from Hono's store.
 */
export function buildEmptyResponse(
	ctx: Context,
	status: number,
	statusText?: string
) {
	const tracking = getUntouchedTracking(ctx)
	if (!tracking) {
		const response = ctx.newResponse(null, status as never)
		response.headers.delete('content-length')
		response.headers.delete('content-type')
		if (statusText === undefined) return response
		return new Response(null, {
			headers: response.headers,
			status,
			statusText,
		})
	}
	const buffered = tracking.adapterHeaders?.filter(
		header => !isBodyHeader(header)
	)
	tracking.adapterHeaders = undefined
	const ResponseClass = getClientSocket(ctx)
		? getLightweightResponse()
		: Response
	return new ResponseClass(
		null,
		new DirectResponseInit(
			status,
			buffered?.length ? createDirectHeaders(buffered, undefined) : undefined,
			statusText
		)
	)
}

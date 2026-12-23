import type { Context } from 'hono'
import { getLightweightResponse } from '../server/node-response'
import { type AdapterHeader, getUntouchedTracking } from './context-tracking'
import { getClientSocket } from './stream-response'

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

	constructor(status: number, headers?: ResponseInit['headers']) {
		this.headers = headers
		this.status = status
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
		if (name in headers) return createHeaderPairs(buffered, contentType)
		headers[name] = value
	}
	if (contentType) headers['content-type'] = contentType
	return headers
}

function createHeaderPairs(
	buffered: readonly AdapterHeader[],
	contentType: string | undefined
) {
	const pairs: [string, string][] = []
	for (const { name, value } of buffered) pairs.push([name, value])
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

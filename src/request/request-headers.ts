import type { Context } from 'hono'
import {
	getBunFramingSnapshot,
	isBunServerRequest,
} from '../helpers/bun-server'
import { hasFetchHeaders, ownsIncoming } from '../server/node-internals'
import { getCurrentRequest, type RequestState } from './request-state-core'
import type { NodeSocketLike } from './socket-bridge'

type Listener = (...args: unknown[]) => void

const MEDIA_TYPE_START_REGEX =
	/\s*[!#$%&'*+.^_`|~0-9A-Za-z-]+\/[!#$%&'*+.^_`|~0-9A-Za-z-]+\s*(?:[;"]|$)/y
const PARAMETER_END_REGEX = /\s*(?:;|$)/y

export interface NodeIncoming {
	headers: Record<string, string | string[] | undefined>
	httpVersionMajor?: number
	on: (event: string, listener: Listener) => unknown
	/**
	 * A body a wrapper buffered before `@hono/node-server`, which serves it
	 * instead of the bytes on the connection.
	 */
	rawBody?: unknown
	rawHeaders?: string[]
	socket?: NodeSocketLike & { remoteAddress?: string }
}

export interface NodeRequestBindings {
	incoming?: NodeIncoming
	outgoing?: NodeSocketLike
}

/** The headers that frame an HTTP/1.x body. */
export type FramingHeader = 'content-length' | 'transfer-encoding'

/**
 * Returns the `@hono/node-server` bindings (`incoming`, `outgoing`) of a
 * request, or an empty object on other runtimes.
 */
export function getNodeBindings(ctx: Context) {
	return (ctx.env as NodeRequestBindings | undefined) ?? {}
}

/**
 * Reads a request header from Node's parsed `IncomingMessage` headers when
 * available, avoiding a Fetch `Headers` allocation on the Node.js path.
 */
export function getRequestHeader(ctx: Context, name: string) {
	return readRequestHeader(ctx.req.raw, getNodeBindings(ctx).incoming, name)
}

/**
 * Reads a header from Node's parsed headers or the Fetch request.
 */
export function readRequestHeader(
	rawRequest: Request,
	incoming: NodeIncoming | undefined,
	name: string
) {
	const incomingHeaders = incoming?.headers
	if (!incomingHeaders) return rawRequest.headers.get(name) ?? undefined
	const value = incomingHeaders[name]
	return Array.isArray(value) ? value.join(', ') : value
}

/**
 * Reads a header of the current request. Node's parsed headers stand for it
 * only while it is the request `@hono/node-server` created for this
 * `incoming` and its Fetch `Headers` were never created. A native `Request`
 * passed with unrelated bindings has headers of its own, and created ones may
 * have been edited in place (`ctx.req.raw.headers.set()`), so both are read
 * from the Fetch request. Never creates a lazy `ctx.req.raw`.
 */
export function readCurrentHeader(state: RequestState, name: string) {
	const { incoming } = state
	const request = getCurrentRequest(state)
	if (incoming && ownsIncoming(request, incoming) && !hasFetchHeaders(request))
		return readRequestHeader(request, incoming, name)
	return request.headers.get(name) ?? undefined
}

/**
 * Reads a header the transport framed the body by, for a request
 * `isTransportFramed()` accepts: from Node's parsed headers, or from the
 * snapshot taken when `Bun.serve` handed the request over. Middleware can
 * edit the Fetch headers in place, but the connection still carries the body
 * the client sent.
 */
export function readTransportFramingHeader(
	{ incoming, rawRequest }: RequestState,
	name: FramingHeader
) {
	if (incoming) return readRequestHeader(rawRequest, incoming, name)
	const snapshot = getBunFramingSnapshot(rawRequest)
	const value =
		name === 'content-length'
			? snapshot?.contentLength
			: snapshot?.transferEncoding
	return value ?? undefined
}

/**
 * Whether a wrapper put the body on Node's `incoming.rawBody`. The headers on
 * the connection do not describe that body, `Content-Length` included.
 */
export function hasIncomingRawBody(incoming: NodeIncoming | undefined) {
	return incoming?.rawBody !== undefined
}

/**
 * Whether the server created the request and enforces HTTP/1.x framing on it
 * (`@hono/node-server` over HTTP/1.x, or `Bun.serve`), so its body cannot be
 * longer than the declared `Content-Length`. HTTP/2 requests on Node.js are
 * not framed: a stream can send more DATA than its `Content-Length`. Neither
 * is a request only passed on with the server's bindings, such as one a
 * wrapped `hono.fetch` built around a decompressed body, or one whose body a
 * wrapper put on `incoming.rawBody`, which can differ from the bytes on the
 * connection. Those bodies are counted, like those of direct `hono.fetch()`
 * or `hono.request()` calls.
 */
export function isTransportFramed({ incoming, rawRequest }: RequestState) {
	if (incoming)
		return (
			incoming.httpVersionMajor === 1 &&
			!hasIncomingRawBody(incoming) &&
			ownsIncoming(rawRequest, incoming)
		)
	return isBunServerRequest(rawRequest)
}

/**
 * Whether the request can carry a body. Only an unchanged HTTP/1.x request
 * `@hono/node-server` created for this `incoming` proves a missing body by
 * its headers (no `Content-Length` or `Transfer-Encoding`), and only without
 * an `incoming.rawBody`, which those headers do not describe. An unchanged
 * HTTP/2 request on Node.js always may have one: a stream can carry DATA
 * frames without either header, also for `GET` and `HEAD`, whose Fetch `body`
 * `@hono/node-server` leaves `null`. Other requests, `Bun.serve` ones included, are checked by
 * their body stream.
 */
export function mayHaveRequestBody(state: RequestState) {
	const { incoming, rawRequest } = state
	const currentRequest = state.ctx.req.raw
	if (currentRequest !== rawRequest || incoming === undefined)
		return currentRequest.body !== null
	if (incoming.httpVersionMajor !== 1 || hasIncomingRawBody(incoming))
		return true
	const { headers } = incoming
	if (headers['transfer-encoding'] !== undefined) return true
	const contentLength = headers['content-length']
	if (contentLength !== undefined && contentLength !== '0') return true
	return !ownsIncoming(rawRequest, incoming) && currentRequest.body !== null
}

/**
 * The request `Content-Type`, read once per request. Body limits, multipart
 * scanning, and parsing all read it from here.
 */
export function getContentType(state: RequestState) {
	if (state.contentType === undefined)
		state.contentType = readCurrentHeader(state, 'content-type') ?? null
	return state.contentType ?? undefined
}

/**
 * Whether a request carries more than one `Content-Type`, which is a
 * singleton header: a comma outside a quoted parameter value (how Fetch
 * `Headers` join repeated headers), or, on Node.js, where `IncomingMessage`
 * keeps only the first `Content-Type`, a second one in `rawHeaders`. Those
 * describe only the request `@hono/node-server` created for `incoming`.
 */
export function hasDuplicateContentType(
	state: RequestState,
	contentType: string
) {
	if (hasUnquotedComma(contentType)) return true
	const { incoming } = state
	const rawHeaders = incoming?.rawHeaders
	if (
		!rawHeaders ||
		incoming.headers['content-type'] === undefined ||
		!ownsIncoming(getCurrentRequest(state), incoming)
	)
		return false
	let count = 0
	for (let index = 0; index < rawHeaders.length; index += 2) {
		const name = rawHeaders[index] as string
		if (name.length === 12 && name.toLowerCase() === 'content-type') count += 1
	}
	return count > 1
}

/**
 * Whether a header value has a comma outside a quoted string, where `\`
 * escapes the next character. A quote that never closes quotes nothing, so a
 * comma after it counts, escaped or not: it can be where Fetch joined the
 * next header to an unterminated one. The next header can also bring the
 * quote that closes it. A quoted comma therefore counts as well when a media
 * type follows it (`a=", text/plain; b="`), or when the closing quote does not
 * end the parameter (`a="open, text/plain; b="c"`).
 */
function hasUnquotedComma(value: string) {
	if (!value.includes(',')) return false
	let escaped = false
	let quoted = false
	let hasCommaInQuote = false
	for (let index = 0; index < value.length; index += 1) {
		const char = value[index]
		if (char === ',') {
			if (!quoted || matchesAt(MEDIA_TYPE_START_REGEX, value, index + 1))
				return true
			hasCommaInQuote = true
			escaped = false
		} else if (escaped) escaped = false
		else if (quoted && char === '\\') escaped = true
		else if (char === '"') {
			if (hasCommaInQuote && !matchesAt(PARAMETER_END_REGEX, value, index + 1))
				return true
			quoted = !quoted
			hasCommaInQuote = false
		}
	}
	return quoted && hasCommaInQuote
}

/** Whether a sticky `regex` matches `value` at `index`. */
function matchesAt(regex: RegExp, value: string, index: number) {
	regex.lastIndex = index
	return regex.test(value)
}

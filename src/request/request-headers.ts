import type { Context } from 'hono'
import { isBunServerRequest } from '../helpers/bun-server'
import { ownsIncoming } from '../server/node-internals'
import type { RequestState } from './request-state-core'
import type { NodeSocketLike } from './socket-bridge'

type Listener = (...args: unknown[]) => void

export interface NodeIncoming {
	headers: Record<string, string | string[] | undefined>
	httpVersionMajor?: number
	on: (event: string, listener: Listener) => unknown
	rawHeaders?: string[]
	socket?: NodeSocketLike & { remoteAddress?: string }
}

export interface NodeRequestBindings {
	incoming?: NodeIncoming
	outgoing?: NodeSocketLike
}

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
 * Whether the server created the request and enforces HTTP/1.x framing on it
 * (`@hono/node-server` over HTTP/1.x, or `Bun.serve`), so its body cannot be
 * longer than the declared `Content-Length`. HTTP/2 requests on Node.js are
 * not framed: a stream can send more DATA than its `Content-Length`. Neither
 * is a request only passed on with the server's bindings, such as one a
 * wrapped `hono.fetch` built around a decompressed body. Those bodies are
 * counted, like those of direct `hono.fetch()` or `hono.request()` calls.
 */
export function isTransportFramed({ incoming, rawRequest }: RequestState) {
	if (incoming)
		return incoming.httpVersionMajor === 1 && ownsIncoming(rawRequest, incoming)
	return isBunServerRequest(rawRequest)
}

/**
 * Whether the request can carry a body. Only an unchanged HTTP/1.x request
 * `@hono/node-server` created for this `incoming` proves a missing body by
 * its headers (no `Content-Length` or `Transfer-Encoding`). An unchanged
 * HTTP/2 request on
 * Node.js always may have one: a stream can carry DATA frames without either
 * header, also for `GET` and `HEAD`, whose Fetch `body` `@hono/node-server`
 * leaves `null`. Other requests, `Bun.serve` ones included, are checked by
 * their body stream.
 */
export function mayHaveRequestBody(state: RequestState) {
	const { incoming, rawRequest } = state
	const currentRequest = state.ctx.req.raw
	if (currentRequest !== rawRequest || incoming === undefined)
		return currentRequest.body !== null
	if (incoming.httpVersionMajor !== 1) return true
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
		state.contentType =
			(state.currentRaw
				? state.currentRaw.headers.get('content-type')
				: readRequestHeader(
						state.rawRequest,
						state.incoming,
						'content-type'
					)) ?? null
	return state.contentType ?? undefined
}

/**
 * Whether a request carries more than one `Content-Type`, which is a
 * singleton header: a comma outside a quoted parameter value (how Fetch
 * `Headers` join repeated headers), or, on Node.js, where `IncomingMessage`
 * keeps only the first `Content-Type`, a second one in `rawHeaders`.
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
		state.ctx.req.raw !== state.rawRequest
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
 * escapes the next character.
 */
function hasUnquotedComma(value: string) {
	if (!value.includes(',')) return false
	let escaped = false
	let quoted = false
	for (const char of value) {
		if (escaped) escaped = false
		else if (quoted && char === '\\') escaped = true
		else if (char === '"') quoted = !quoted
		else if (char === ',' && !quoted) return true
	}
	return false
}

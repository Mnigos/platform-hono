import type { IncomingMessage } from 'node:http'
import { PayloadTooLargeException } from '@nestjs/common'
import type { Context } from 'hono'
import {
	DEFAULT_BODY_LIMIT,
	type HonoAdapterOptions,
	type RequestSizeLimit,
} from '../options'
import {
	type FramingHeader,
	getNodeBindings,
	hasIncomingRawBody,
	readTransportFramingHeader,
} from '../request/request-headers'
import { hasTrustedFraming } from '../request/request-state'
import {
	getCurrentRequestHeader,
	getExistingState,
	isOriginalRequest,
	replaceRawRequest,
} from '../request/request-state-core'
import { ownsIncoming, ownsUnreadIncoming } from '../server/node-internals'
import { trackBodyRead } from '../server/pipelined-requests'
import {
	type CollectedBody,
	cancelBody,
	checkBufferedBody,
	concatChunks,
	drainIncoming,
	getChunkSize,
	type NodeRequestEnvironment,
	readIncomingBody,
	readStreamBody,
	rejectIncomingBody,
} from './body-reading'
import {
	createMultipartLimitScanner,
	type MultipartLimitScanner,
} from './multipart-limits'
import { createUnreadRequest } from './unread-request'

const BODY_LIMIT_REGEX = /^\s*(\d*\.?\d+)\s*(b|kb|mb|gb|tb|pb)?\s*$/i
const DECIMAL_DIGITS_REGEX = /^\d+$/
/** Methods `@hono/node-server` gives no Fetch body, whatever the client sent. */
const BODYLESS_NODE_METHODS = new Set(['GET', 'HEAD', 'TRACE'])

/**
 * Enforces body limits independently from body parsing. The adapter should call
 * this for requests whose body parser is skipped. Returns `undefined` when the
 * declared `Content-Length` already proves the body is within the limit, so
 * callers can continue without awaiting.
 *
 * The limit is `requestSizeLimit.maxBytes`, or the adapter `bodyLimit`, capped
 * by `parserLimit` (the matching `useBodyParser()` limit), which never raises
 * it. On a tie the route limit's `errorMessage` wins.
 */
export function enforceRequestBodyLimit(
	ctx: Context,
	options: HonoAdapterOptions,
	requestSizeLimit?: RequestSizeLimit,
	contentType = getCurrentRequestHeader(ctx, 'content-type'),
	parserLimit?: number
) {
	const { errorMessage, maxBytes } = getEffectiveLimit(
		ctx,
		options,
		requestSizeLimit,
		parserLimit
	)
	const multipartScanner = options.multipartLimits
		? createMultipartLimitScanner(contentType, options.multipartLimits)
		: undefined
	if (maxBytes === Number.POSITIVE_INFINITY && !multipartScanner) {
		// No limit still rejects a length no body can have.
		const contentLength = parseContentLength(
			getFramingHeader(ctx, 'content-length', hasTrustedFraming(ctx))
		)
		if (contentLength !== undefined && contentLength > Number.MAX_SAFE_INTEGER)
			return rejectDeclaredLength(ctx, 'Payload too large', contentLength)
		return
	}

	return enforceRawBodyLimit(ctx, maxBytes, errorMessage, multipartScanner)
}

/**
 * Enforces the limits of `enforceRequestBodyLimit()` on a body middleware
 * already read, which cannot be counted any more: only the `Content-Length`
 * the server framed it by still proves its size. Returns `undefined` when
 * there is none or it is within the limit.
 */
export function enforceConsumedBodyLimit(
	ctx: Context,
	options: HonoAdapterOptions,
	requestSizeLimit?: RequestSizeLimit,
	parserLimit?: number
) {
	if (!hasTrustedFraming(ctx)) return
	const contentLength = parseContentLength(
		getFramingHeader(ctx, 'content-length', true)
	)
	const { errorMessage, maxBytes } = getEffectiveLimit(
		ctx,
		options,
		requestSizeLimit,
		parserLimit
	)
	if (contentLength !== undefined && contentLength > maxBytes)
		return rejectDeclaredLength(ctx, errorMessage, contentLength)
}

/** The lowest limit that applies to the body, and the message it rejects with. */
function getEffectiveLimit(
	ctx: Context,
	options: HonoAdapterOptions,
	requestSizeLimit: RequestSizeLimit | undefined,
	parserLimit: number | undefined
) {
	const baseLimit = getBaseBodyLimit(options, requestSizeLimit)
	if (parserLimit !== undefined && parserLimit < baseLimit)
		return {
			errorMessage: getParserLimitMessage(ctx, parserLimit),
			maxBytes: parserLimit,
		}
	return {
		errorMessage: requestSizeLimit?.errorMessage ?? 'Payload too large',
		maxBytes: baseLimit,
	}
}

/**
 * The body size an error message can state: the bytes already read, or the
 * length the transport framed the body by. A `Content-Length` middleware or a
 * native request set proves nothing about the body, so it is not reported.
 */
function getKnownBodySize(ctx: Context) {
	const buffered = getExistingState(ctx)?.bufferedBody
	if (buffered) return buffered.byteLength
	if (!hasTrustedFraming(ctx)) return
	return parseContentLength(getFramingHeader(ctx, 'content-length', true))
}

/**
 * The error message of a `useBodyParser()` limit, as Hono's body limit
 * middleware reports it.
 */
function getParserLimitMessage(ctx: Context, maxSize: number) {
	return `Body size exceeded: ${maxSize} bytes. Size: ${getKnownBodySize(ctx) ?? 'unknown'} bytes. Method: ${ctx.req.method}. Path: ${ctx.req.path}`
}

function enforceRawBodyLimit(
	ctx: Context,
	maxBytes: number,
	errorMessage: string,
	multipartScanner?: MultipartLimitScanner
) {
	const buffered = getExistingState(ctx)?.bufferedBody
	// A body already read has a known size, whatever its headers say.
	if (buffered) {
		checkBufferedBody(buffered, { errorMessage, maxBytes, multipartScanner })
		return
	}
	const trustedFraming = hasTrustedFraming(ctx)
	const contentLength = parseContentLength(
		getFramingHeader(ctx, 'content-length', trustedFraming)
	)
	// The length on the connection says nothing about an `incoming.rawBody`,
	// whose own bytes are counted instead.
	if (
		contentLength !== undefined &&
		!hasIncomingRawBody(getNodeBindings(ctx).incoming)
	) {
		if (contentLength > maxBytes || contentLength > Number.MAX_SAFE_INTEGER)
			return rejectDeclaredLength(ctx, errorMessage, contentLength)
		if (
			!multipartScanner &&
			trustedFraming &&
			getFramingHeader(ctx, 'transfer-encoding', trustedFraming) === undefined
		)
			return
	}

	const incoming = (ctx.env as NodeRequestEnvironment | undefined)?.incoming
	const ownsConnection = ownsConnectionBody(ctx, incoming)
	const read = readBodyWithinLimit(
		ctx,
		maxBytes,
		errorMessage,
		multipartScanner
	)
	if (ownsConnection) trackBodyRead(incoming, read)
	return read
}

/**
 * A header that frames the body (`Content-Length`, `Transfer-Encoding`). Over
 * trusted framing it is the one the transport framed the body by, whatever
 * middleware set on the Fetch headers since. Other requests are framed by
 * their own Fetch headers.
 */
function getFramingHeader(
	ctx: Context,
	name: FramingHeader,
	trustedFraming: boolean
) {
	const state = trustedFraming ? getExistingState(ctx) : undefined
	return state
		? readTransportFramingHeader(state, name)
		: getCurrentRequestHeader(ctx, name)
}

/**
 * Whether the current request is the one `@hono/node-server` created for
 * exactly this `incoming`, so its body is the one on the connection. A
 * replacement, or a native request passed with these bindings, has a body of
 * its own: rejecting that one says nothing about the connection, which must
 * stay open and unread by the adapter.
 */
function ownsConnectionBody(
	ctx: Context,
	incoming: IncomingMessage | undefined
): incoming is IncomingMessage {
	if (!incoming) return false
	const state = getExistingState(ctx)
	return (
		(!state || isOriginalRequest(state)) && ownsIncoming(ctx.req.raw, incoming)
	)
}

/**
 * Refuses a body by its declared `Content-Length`, unread. An unchanged
 * `@hono/node-server` request is refused on Node's `IncomingMessage`
 * (`Connection: close` over HTTP/1.x, see `rejectIncomingBody`), without
 * creating the Fetch body stream only to cancel it; other requests cancel
 * their Fetch body.
 */
function rejectDeclaredLength(
	ctx: Context,
	errorMessage: string,
	contentLength: number
) {
	const env = ctx.env as NodeRequestEnvironment | undefined
	const incoming = env?.incoming
	if (ownsConnectionBody(ctx, incoming))
		rejectIncomingBody({ ...env, incoming }, contentLength)
	else if (!getExistingState(ctx)?.pendingRawRequest)
		cancelBody(ctx.req.raw.body)
	return Promise.reject(new PayloadTooLargeException(errorMessage))
}

/**
 * Whether the body can be read from Node's `IncomingMessage` itself: the
 * request is still the `@hono/node-server` request of exactly this
 * `incoming`, whose Fetch request was never created and whose body nothing
 * read, and its method has a Fetch body there. That skips the Fetch request
 * and web stream `@hono/node-server` would build to read it, which still owns
 * the response and the connection. Every other body is read from its Fetch
 * stream: a native or wrapped request has a body of its own, an
 * `incoming.rawBody` (set by a framework in front) is the body
 * `@hono/node-server` serves, and a stream with an encoding set, already
 * read, errored, or aborted is left to `@hono/node-server`, which recovers a
 * body an aborted client sent in full.
 */
function canReadIncoming(
	ctx: Context,
	rawRequest: Request,
	incoming: IncomingMessage | undefined
): incoming is IncomingMessage {
	const state = getExistingState(ctx)
	return (
		incoming !== undefined &&
		state !== undefined &&
		rawRequest === state.rawRequest &&
		!BODYLESS_NODE_METHODS.has(rawRequest.method) &&
		!(
			'rawBody' in incoming &&
			(incoming as { rawBody?: unknown }).rawBody instanceof Buffer
		) &&
		incoming.readableEncoding === null &&
		!incoming.readableDidRead &&
		!incoming.readableAborted &&
		!incoming.errored &&
		!incoming.destroyed &&
		ownsUnreadIncoming(rawRequest, incoming)
	)
}

async function readBodyWithinLimit(
	ctx: Context,
	maxBytes: number,
	errorMessage: string,
	multipartScanner?: MultipartLimitScanner
) {
	const rawRequest = ctx.req.raw
	const env = ctx.env as NodeRequestEnvironment | undefined
	const incoming = env?.incoming
	const limit = { errorMessage, maxBytes, multipartScanner }
	let body: CollectedBody
	if (canReadIncoming(ctx, rawRequest, incoming))
		body = await readIncomingBody(
			env as NodeRequestEnvironment,
			incoming,
			limit
		)
	else if (rawRequest.body)
		body = await readStreamBody(
			rawRequest.body,
			ownsConnectionBody(ctx, incoming) ? env : undefined,
			limit
		)
	else {
		if (ownsConnectionBody(ctx, incoming))
			await enforceIncomingBodyLimit(
				env as NodeRequestEnvironment & { incoming: IncomingMessage },
				maxBytes,
				errorMessage
			)
		return
	}

	// The body is read once: the parser reads these bytes, and `ctx.req.raw`
	// becomes an unread copy of them when something reads it.
	const bytes = concatChunks(body.chunks, body.size)
	const state = getExistingState(ctx)
	if (state) state.bufferedBody = bytes
	replaceRawRequest(ctx, () => createUnreadRequest(rawRequest, bytes))
}

async function enforceIncomingBodyLimit(
	env: NodeRequestEnvironment & { incoming: IncomingMessage },
	maxBytes: number,
	errorMessage: string
) {
	const { incoming } = env
	const { headers } = incoming
	const contentLength = parseContentLength(headers['content-length'])
	if (
		contentLength !== undefined &&
		(contentLength > maxBytes || contentLength > Number.MAX_SAFE_INTEGER)
	) {
		rejectIncomingBody(env, contentLength)
		throw new PayloadTooLargeException(errorMessage)
	}
	// Only HTTP/1.x proves a missing body by its headers: an HTTP/2 stream can
	// carry DATA frames without either header.
	if (
		incoming.httpVersionMajor === 1 &&
		headers['transfer-encoding'] === undefined &&
		(headers['content-length'] === undefined || contentLength === 0)
	)
		return

	let size = 0
	// Leaving the loop must not destroy the request: that would reset the
	// connection before the client receives the `413`. The rest is drained
	// once the iterator let go of the stream.
	for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
		size += getChunkSize(chunk)
		if (size > maxBytes) break
	}
	if (size <= maxBytes) return
	drainIncoming(env)
	throw new PayloadTooLargeException(errorMessage)
}

/**
 * A `Content-Length` of plain decimal digits as a number, or `undefined` for
 * a missing or malformed value (such as `10abc`, `-1`, or `10, 20`), whose
 * declared length is never trusted.
 */
function parseContentLength(value: string | undefined) {
	if (value === undefined || !DECIMAL_DIGITS_REGEX.test(value)) return
	return Number(value)
}

function getBaseBodyLimit(
	options: HonoAdapterOptions,
	requestSizeLimit?: RequestSizeLimit
) {
	if (requestSizeLimit) return requestSizeLimit.maxBytes
	if (options.bodyLimit === false) return Number.POSITIVE_INFINITY
	return options.bodyLimit ?? DEFAULT_BODY_LIMIT
}

/**
 * Parses Nest body parser limits such as `10kb` or `1.5mb` into bytes.
 */
export function parseBodyLimit(limit: number | string | undefined) {
	if (typeof limit === 'number') {
		if (!(Number.isFinite(limit) && limit >= 0))
			throw new Error(`Invalid body parser limit: ${limit}`)
		return limit
	}
	if (limit === undefined) return
	const match = limit.match(BODY_LIMIT_REGEX)
	if (!match) throw new Error(`Invalid body parser limit: ${limit}`)
	const multipliers = {
		b: 1,
		gb: 1024 ** 3,
		kb: 1024,
		mb: 1024 ** 2,
		pb: 1024 ** 5,
		tb: 1024 ** 4,
	}
	const unit = (match[2]?.toLowerCase() ?? 'b') as keyof typeof multipliers
	const bytes = Math.floor(Number(match[1]) * multipliers[unit])
	// A long digit string can still overflow to Infinity.
	if (!(Number.isFinite(bytes) && bytes >= 0))
		throw new Error(`Invalid body parser limit: ${limit}`)
	return bytes
}

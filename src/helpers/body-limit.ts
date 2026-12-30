import type { IncomingMessage, ServerResponse } from 'node:http'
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
	replaceRawRequest,
} from '../request/request-state-core'
import {
	createMultipartLimitScanner,
	type MultipartLimitScanner,
} from './multipart-limits'

const BODY_LIMIT_REGEX = /^\s*(\d*\.?\d+)\s*(b|kb|mb|gb|tb|pb)?\s*$/i
const DECIMAL_DIGITS_REGEX = /^\d+$/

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
			return rejectDeclaredLength(ctx, 'Payload too large')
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
		return rejectDeclaredLength(ctx, errorMessage)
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
 * The error message of a `useBodyParser()` limit, as Hono's body limit
 * middleware reports it.
 */
function getParserLimitMessage(ctx: Context, maxSize: number) {
	return `Body size exceeded: ${maxSize} bytes. Size: ${getCurrentRequestHeader(ctx, 'content-length') ?? 'unknown'} bytes. Method: ${ctx.req.method}. Path: ${ctx.req.path}`
}

interface NodeRequestEnvironment {
	incoming?: IncomingMessage
	outgoing?: ServerResponse
}

function enforceRawBodyLimit(
	ctx: Context,
	maxBytes: number,
	errorMessage: string,
	multipartScanner?: MultipartLimitScanner
) {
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
			return rejectDeclaredLength(ctx, errorMessage)
		if (
			!multipartScanner &&
			trustedFraming &&
			getFramingHeader(ctx, 'transfer-encoding', trustedFraming) === undefined
		)
			return
	}

	return readBodyWithinLimit(ctx, maxBytes, errorMessage, multipartScanner)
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

async function rejectDeclaredLength(ctx: Context, errorMessage: string) {
	const rawRequest = ctx.req.raw
	if (rawRequest.body) await rawRequest.body.cancel().catch(() => undefined)
	else discardIncoming(ctx.env as NodeRequestEnvironment | undefined)
	throw new PayloadTooLargeException(errorMessage)
}

/**
 * Stops reading a Node.js request body that is rejected unread, and destroys
 * the request once the response is sent. Destroying it at once would reset
 * the connection before the client receives the `413`.
 */
function discardIncoming(env: NodeRequestEnvironment | undefined) {
	const incoming = env?.incoming
	if (!incoming) return
	incoming.pause()
	const outgoing = env.outgoing
	if (!outgoing || outgoing.writableFinished || outgoing.destroyed) {
		incoming.destroy()
		return
	}
	const destroy = () => incoming.destroy()
	outgoing.once('finish', destroy)
	outgoing.once('close', destroy)
}

async function readBodyWithinLimit(
	ctx: Context,
	maxBytes: number,
	errorMessage: string,
	multipartScanner?: MultipartLimitScanner
) {
	const rawRequest = ctx.req.raw
	const env = ctx.env as NodeRequestEnvironment | undefined
	if (!rawRequest.body) {
		if (env?.incoming)
			await enforceIncomingBodyLimit(
				env as NodeRequestEnvironment & { incoming: IncomingMessage },
				maxBytes,
				errorMessage
			)
		return
	}

	const reader = rawRequest.body.getReader()
	const chunks: Uint8Array[] = []
	let size = 0

	for (;;) {
		const { done, value } = await reader.read()
		if (done) break

		size += value.byteLength
		if (size > maxBytes) {
			await reader.cancel().catch(() => undefined)
			throw new PayloadTooLargeException(errorMessage)
		}
		try {
			multipartScanner?.write(value)
		} catch (error) {
			await reader.cancel().catch(() => undefined)
			throw error
		}

		chunks.push(value)
	}

	// The adapter's own unread copy, not a replacement by middleware: a body
	// parsed before still describes it.
	replaceRawRequest(
		ctx,
		() =>
			new Request(rawRequest.url, {
				body: new ReadableStream({
					start(controller) {
						for (const chunk of chunks) controller.enqueue(chunk)
						controller.close()
					},
				}),
				duplex: 'half',
				headers: rawRequest.headers,
				method: rawRequest.method,
				signal: rawRequest.signal,
			} as RequestInit & { duplex: 'half' })
	)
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
		discardIncoming(env)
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
	// connection before the client receives the `413`.
	for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
		size +=
			typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
		if (size <= maxBytes) continue

		discardIncoming(env)
		throw new PayloadTooLargeException(errorMessage)
	}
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

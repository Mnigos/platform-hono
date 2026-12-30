import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { PayloadTooLargeException } from '@nestjs/common'
import { markClosingSocket } from '../server/pipelined-requests'
import type { MultipartLimitScanner } from './multipart-limits'

export interface NodeRequestEnvironment {
	incoming?: IncomingMessage
	outgoing?: ServerResponse
}

export interface BodyReadLimit {
	errorMessage: string
	maxBytes: number
	multipartScanner?: MultipartLimitScanner
}

export interface CollectedBody {
	chunks: Uint8Array[]
	size: number
}

/**
 * How much more of a rejected body is read and thrown away, the same cap
 * `@hono/node-server` uses. A client that sends no faster than it is read
 * (a `fetch()` upload) gets its `413` only once the body was taken in;
 * `DRAIN_TIMEOUT_MS` bounds a slow one.
 */
const DRAIN_MAX_BYTES = 64 * 1024 * 1024
/** How long after the response the rest of such a body may take to arrive. */
const DRAIN_TIMEOUT_MS = 500

const noop = () => undefined

/**
 * Says `Connection: close` on an HTTP/1.x response whose connection ends
 * with it, so the client never sends another request on it, and has those it
 * already pipelined dropped (see `guardPipelinedRequests`). HTTP/2 forbids
 * the header, and only the stream ends there.
 */
function closeConnection(incoming: IncomingMessage, outgoing: ServerResponse) {
	if (!(incoming.httpVersionMajor < 2) || outgoing.headersSent) return
	outgoing.setHeader('connection', 'close')
	markClosingSocket(incoming, outgoing)
}

/** The size in bytes; a stream with an encoding set emits strings. */
export function getChunkSize(chunk: Buffer | string) {
	return typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
}

/**
 * Keeps reading a socket after a `Connection: close` response until the
 * returned function is called. Node.js destroys the socket once such a
 * response is sent (`socket.destroySoon()`), and destroying a socket whose
 * client is still sending makes the kernel reset the connection (TCP RST),
 * so the client loses the response (`write EPIPE` in `fetch()`). Until then
 * only its sending side is ended; the returned function puts the socket's own
 * `destroySoon()` back, and calls it when the response was already sent.
 */
function holdSocketOpen(socket: Socket | null | undefined) {
	const destroySoon = socket?.destroySoon
	if (!socket || typeof destroySoon !== 'function') return noop
	const ownDescriptor = Object.getOwnPropertyDescriptor(socket, 'destroySoon')
	let held = true
	let ended = false
	const hold = () => {
		if (!held) return destroySoon.call(socket)
		ended = true
		socket.end()
	}
	socket.destroySoon = hold
	return () => {
		if (!held) return
		held = false
		// Something that wrapped `hold` since keeps its wrapper, which now
		// reaches the original.
		if (socket.destroySoon === hold) {
			if (ownDescriptor)
				Object.defineProperty(socket, 'destroySoon', ownDescriptor)
			else Reflect.deleteProperty(socket, 'destroySoon')
		}
		if (ended) destroySoon.call(socket)
	}
}

/**
 * Stops reading a Node.js request body that is rejected before it was read to
 * the end, and destroys the request once the response is sent. Destroying it
 * at once would reset the connection before the client receives the `413`.
 */
export function discardIncoming(
	incoming: IncomingMessage,
	outgoing: ServerResponse | undefined
) {
	incoming.pause()
	if (!outgoing || outgoing.writableFinished || outgoing.destroyed) {
		incoming.destroy()
		return
	}
	closeConnection(incoming, outgoing)
	const destroy = () => {
		outgoing.off('finish', destroy)
		outgoing.off('close', destroy)
		incoming.destroy()
	}
	outgoing.once('finish', destroy)
	outgoing.once('close', destroy)
}

/**
 * Discards the rest of a Node.js HTTP/1.x body rejected while it was read,
 * so a client still sending it can finish and read the response: closing the
 * connection under a client that is still sending resets it, and the client
 * can lose the response. The response says `Connection: close`, as the
 * connection ends with it. Up to `DRAIN_MAX_BYTES` more are read, until
 * `DRAIN_TIMEOUT_MS` after the response is sent; a longer or slower body is
 * discarded as `discardIncoming()` does, and so is an HTTP/2 one, whose
 * stream ends on its own. Every listener and the timer go with the first
 * event that ends the drain.
 */
export function drainIncoming(env: NodeRequestEnvironment | undefined) {
	const incoming = env?.incoming
	if (!incoming) return
	const { outgoing } = env
	if (!(incoming.httpVersionMajor < 2 && outgoing) || incoming.destroyed) {
		if (!incoming.readableEnded) discardIncoming(incoming, outgoing)
		return
	}
	closeConnection(incoming, outgoing)
	if (incoming.readableEnded) return
	let drained = 0
	let stopped = false
	let timer: ReturnType<typeof setTimeout> | undefined
	const release = holdSocketOpen(incoming.socket)
	const stop = () => {
		stopped = true
		release()
		clearTimeout(timer)
		incoming.off('data', onData)
		incoming.off('end', stop)
		incoming.off('error', stop)
		incoming.off('close', stop)
		outgoing.off('finish', startTimer)
		outgoing.off('close', abandon)
	}
	// The body went on too long, or the response will not be sent (the
	// client is gone): stop at once.
	const abandon = () => {
		stop()
		incoming.destroy()
	}
	const onData = (chunk: Buffer | string) => {
		drained += getChunkSize(chunk)
		if (drained <= DRAIN_MAX_BYTES) return
		stop()
		discardIncoming(incoming, outgoing)
	}
	const startTimer = () => {
		outgoing.off('finish', startTimer)
		outgoing.off('close', abandon)
		timer = setTimeout(abandon, DRAIN_TIMEOUT_MS)
		timer.unref?.()
	}
	incoming.once('end', stop)
	incoming.once('error', stop)
	incoming.once('close', stop)
	if (outgoing.writableFinished) startTimer()
	else {
		outgoing.once('finish', startTimer)
		outgoing.once('close', abandon)
	}
	// Last: reading must not start before everything that ends it is in place.
	incoming.on('data', onData)
	if (!stopped) incoming.resume()
}

/**
 * Refuses a Node.js body by its declared length, unread. A body of up to
 * `DRAIN_MAX_BYTES` is drained as `drainIncoming()` does: closing the
 * connection with its bytes still unread makes the kernel reset it, and a
 * client still sending them (`fetch()` uploading a form) loses the `413`
 * with `write EPIPE`. A longer body is discarded as `discardIncoming()`
 * does, without reading any of it.
 */
export function rejectIncomingBody(
	env: NodeRequestEnvironment & { incoming: IncomingMessage },
	declaredLength: number
) {
	if (declaredLength > DRAIN_MAX_BYTES)
		discardIncoming(env.incoming, env.outgoing)
	else drainIncoming(env)
}

/**
 * Adds a chunk to a body being read. Returns the error to reject the request
 * with once the body goes over its limit or the multipart limits.
 */
function collectChunk(
	body: CollectedBody,
	chunk: Uint8Array,
	{ errorMessage, maxBytes, multipartScanner }: BodyReadLimit
) {
	body.size += chunk.byteLength
	if (body.size > maxBytes) return new PayloadTooLargeException(errorMessage)
	try {
		multipartScanner?.write(chunk)
	} catch (error) {
		return error
	}
	body.chunks.push(chunk)
}

/**
 * Checks a body that was already read against limits that apply to it since,
 * and throws the error to reject the request with. Nothing is left to drain.
 */
export function checkBufferedBody(bytes: Uint8Array, limit: BodyReadLimit) {
	const error = collectChunk({ chunks: [], size: 0 }, bytes, limit)
	if (error) throw error
}

/** Reads a body from Node's `IncomingMessage` within its limits. */
export async function readIncomingBody(
	env: NodeRequestEnvironment,
	incoming: IncomingMessage,
	limit: BodyReadLimit
) {
	const body: CollectedBody = { chunks: [], size: 0 }
	let error: unknown
	// Leaving the loop must not destroy the request: that would reset the
	// connection before the client receives the response. The rest is drained
	// once the iterator let go of the stream.
	for await (const chunk of incoming.iterator({ destroyOnReturn: false })) {
		error = collectChunk(body, chunk, limit)
		if (error) break
	}
	if (error) {
		drainIncoming(env)
		throw error
	}
	return body
}

/** A body stream, or the reader that holds it. */
interface Cancelable {
	cancel: () => Promise<void>
}

/**
 * Starts cancelling a Fetch body nothing will read (of a rejected request, or
 * of the response to a `HEAD` request), without waiting for it. The body of a
 * request or response something cloned is one of two branches, and cancelling
 * it settles only once the clone's body is cancelled or read too, which may
 * never happen.
 */
export function cancelBody(body: Cancelable | null) {
	body?.cancel().catch(noop)
}

/**
 * Reads a Fetch body stream within its limits. With `env`, the bindings of
 * the connection the body arrives on, a rejected body is drained as
 * `readIncomingBody()` drains it.
 */
export async function readStreamBody(
	stream: ReadableStream<Uint8Array>,
	env: NodeRequestEnvironment | undefined,
	limit: BodyReadLimit
) {
	const body: CollectedBody = { chunks: [], size: 0 }
	const reader = stream.getReader()
	for (;;) {
		const { done, value } = await reader.read()
		if (done) return body
		// `@hono/node-server` streams the strings of an `IncomingMessage`
		// with an encoding set as they are.
		const chunk =
			typeof value === 'string'
				? Buffer.from(value, env?.incoming?.readableEncoding ?? 'utf8')
				: value
		const error = collectChunk(body, chunk, limit)
		if (error) {
			cancelBody(reader)
			drainIncoming(env)
			throw error
		}
	}
}

/**
 * The chunks of a body as one `Uint8Array` that owns its whole buffer. A
 * single chunk is used as it is only when it does: Node.js hands out views
 * of shared pool and socket buffers, whose other bytes `rawBody.buffer`
 * would otherwise expose.
 */
export function concatChunks(chunks: Uint8Array[], size: number) {
	const [first] = chunks
	if (
		chunks.length === 1 &&
		first &&
		first.buffer instanceof ArrayBuffer &&
		first.byteOffset === 0 &&
		first.byteLength === first.buffer.byteLength
	)
		return first as Uint8Array<ArrayBuffer>
	const bytes = new Uint8Array(size)
	let offset = 0
	for (const chunk of chunks) {
		bytes.set(chunk, offset)
		offset += chunk.byteLength
	}
	return bytes
}

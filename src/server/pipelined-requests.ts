import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'

type RequestListener = (
	incoming: IncomingMessage,
	outgoing: ServerResponse
) => unknown

/** The `Connection: close` response each closing connection ends with. */
const closingSockets = new WeakMap<Socket, ServerResponse>()
/** Closing connections a later request was already dropped on. */
const droppedSockets = new WeakSet<Socket>()
/** The body being counted on a connection; settles once it was, never rejects. */
const bodyReads = new WeakMap<Socket, Promise<void>>()

/**
 * Marks the connection of a rejected HTTP/1.x request as ending with its
 * response, so `guardPipelinedRequests()` drops every request behind it.
 */
export function markClosingSocket(
	incoming: IncomingMessage,
	outgoing: ServerResponse
) {
	// Null once the socket is gone, whatever the types say.
	if (incoming.socket) closingSockets.set(incoming.socket, outgoing)
}

/**
 * Holds requests pipelined behind `incoming` until its body was counted,
 * since only then is it known whether the connection goes on.
 */
export function trackBodyRead(
	{ socket }: IncomingMessage,
	read: Promise<unknown>
) {
	if (!socket) return
	const settle = () => {
		if (bodyReads.get(socket) === settled) bodyReads.delete(socket)
	}
	const settled: Promise<void> = read.then(settle, settle)
	bodyReads.set(socket, settled)
}

/**
 * Ignores a request behind a rejected one: its bytes are thrown away, and the
 * connection closes once the rejection was sent, also when that response
 * replaced its `Connection: close`. Closing it earlier would lose the
 * response.
 */
function dropRequest(incoming: IncomingMessage, rejection: ServerResponse) {
	const { socket } = incoming
	incoming.resume()
	if (droppedSockets.has(socket)) return
	droppedSockets.add(socket)
	const close = () => socket.destroySoon()
	if (rejection.writableFinished) close()
	else rejection.once('finish', close)
}

/**
 * Puts the check for pipelined HTTP/1.x requests in front of a Node.js
 * request listener. A server must not process a request that follows the one
 * it answers with `Connection: close` (RFC 9112, section 9.6): its client
 * never gets a response, so it must not have side effects either. Node.js
 * emits a pipelined request as soon as it is parsed, before the body in
 * front of it was counted, so such a request waits for that.
 */
export function guardPipelinedRequests(listener: RequestListener) {
	const admit: RequestListener = (incoming, outgoing) => {
		const { socket } = incoming
		const rejection = closingSockets.get(socket)
		if (rejection) return dropRequest(incoming, rejection)
		const read = bodyReads.get(socket)
		if (!read) return listener(incoming, outgoing)
		// A client that left meanwhile gets no answer, and the listener would
		// miss the `close` event that says so.
		return read.then(() =>
			socket.destroyed ? undefined : admit(incoming, outgoing)
		)
	}
	return admit
}

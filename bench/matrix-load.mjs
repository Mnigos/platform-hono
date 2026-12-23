// Raw keep-alive HTTP/1.1 load generator for bench/matrix.mjs. Each worker
// thread runs this file with `workerData`, posts `ready`, waits for the shared
// `endTime`, and posts back its counts and a latency histogram.
import { connect } from 'node:net'
import { isMainThread, parentPort, workerData } from 'node:worker_threads'

export const BUCKET_US = 10
export const BUCKETS = 100_000 // 10 µs buckets up to 1 s, plus one overflow bucket
// Longest wait for one response (connect included) before it counts as failed.
export const REQUEST_TIMEOUT_MS = 2000
// Requests still in flight at the deadline get at most this long to finish.
// They no longer count towards throughput or latency, only as errors.
const DRAIN_MS = 1000
const CR = 13
const LF = 10

// Lower-cased, trimmed tokens of a comma-separated header such as
// `Connection` or `Transfer-Encoding`.
function headerTokens(value) {
	return (value ?? '')
		.toLowerCase()
		.split(',')
		.map(token => token.trim())
		.filter(Boolean)
}

// End offset of a chunked body starting at `offset`, with its decoded chunks,
// or undefined while it is incomplete. Consumes the trailer section through
// its terminating empty line.
function parseChunked(buffer, offset) {
	const chunks = []
	let cursor = offset
	for (;;) {
		const lineEnd = buffer.indexOf('\r\n', cursor)
		if (lineEnd === -1) return
		const size = Number.parseInt(buffer.toString('latin1', cursor, lineEnd), 16)
		if (Number.isNaN(size) || size < 0) throw new Error('Invalid chunk size')
		const dataStart = lineEnd + 2
		if (size === 0) {
			if (buffer.length < dataStart + 2) return
			if (buffer[dataStart] === CR && buffer[dataStart + 1] === LF)
				return { chunks, end: dataStart + 2 }
			const trailerEnd = buffer.indexOf('\r\n\r\n', dataStart)
			if (trailerEnd === -1) return
			return { chunks, end: trailerEnd + 4 }
		}
		if (buffer.length < dataStart + size + 2) return
		chunks.push(buffer.subarray(dataStart, dataStart + size))
		cursor = dataStart + size + 2
	}
}

// Parses one HTTP/1.1 response from the start of `buffer`, or returns
// undefined while it is incomplete. With `eof`, the connection has closed, so
// a body without `Content-Length` or chunked framing ends at the buffer's end.
// `close` is set when the server closes the connection after this response.
export function parseResponse(buffer, method, eof = false) {
	const headEnd = buffer.indexOf('\r\n\r\n')
	if (headEnd === -1) return
	const lines = buffer.toString('latin1', 0, headEnd).split('\r\n')
	const statusLine = lines[0]
	if (!statusLine.startsWith('HTTP/1.'))
		throw new Error(`Invalid status line ${JSON.stringify(statusLine)}`)
	const status = Number(statusLine.slice(9, 12))
	const headers = {}
	for (const line of lines.slice(1)) {
		const colon = line.indexOf(':')
		const name = line.slice(0, colon).toLowerCase()
		const value = line.slice(colon + 1).trim()
		headers[name] = name in headers ? `${headers[name]}, ${value}` : value
	}
	const connection = headerTokens(headers.connection)
	const close =
		connection.includes('close') ||
		(statusLine.startsWith('HTTP/1.0') && !connection.includes('keep-alive'))
	const offset = headEnd + 4
	const done = (body, length, closeDelimited = false) => ({
		body,
		close: close || closeDelimited,
		headers,
		length,
		status,
	})
	if (method === 'HEAD' || status === 204 || status === 304)
		return done('', offset)
	if (headerTokens(headers['transfer-encoding']).includes('chunked')) {
		const chunked = parseChunked(buffer, offset)
		if (!chunked) return
		return done(Buffer.concat(chunked.chunks).toString(), chunked.end)
	}
	if (headers['content-length'] !== undefined) {
		const length = Number(headers['content-length'])
		if (!Number.isInteger(length) || length < 0)
			throw new Error(`Invalid Content-Length ${headers['content-length']}`)
		const end = offset + length
		if (buffer.length < end) return
		return done(buffer.toString('utf8', offset, end), end)
	}
	// No framing: the body runs until the server closes the connection.
	if (!eof) return
	return done(buffer.toString('utf8', offset), buffer.length, true)
}

// Runs requests on one socket, one in flight at a time, until `deadline`
// passes. Every request ends exactly once: `onResponse(response, latencyMs,
// inWindow)` for a complete response, where `inWindow` tells whether it
// completed by the deadline, or `onError(reason)` for a connect failure, socket
// error, timeout, malformed or truncated response. Resolves `'reconnect'` when
// the server closed the connection cleanly before the deadline.
function runSocket({ deadline, method, port, request, stopAt }, handlers) {
	return new Promise(resolve => {
		const socket = connect({ host: '127.0.0.1', noDelay: true, port })
		let buffer = Buffer.alloc(0)
		let outcome = 'done'
		let pending = false
		let sentAt = performance.now()
		let timer
		const arm = () => {
			pending = true
			clearTimeout(timer)
			const wait = Math.min(REQUEST_TIMEOUT_MS, stopAt - performance.now())
			timer = setTimeout(() => fail('timed out'), Math.max(1, wait))
		}
		const fail = reason => {
			if (!pending) return
			pending = false
			clearTimeout(timer)
			handlers.onError(reason)
			socket.destroy()
		}
		// The first request keeps the timer armed before connecting, so its
		// timeout includes the connect; later keep-alive requests get a fresh one.
		const send = (rearm = true) => {
			buffer = Buffer.alloc(0)
			if (rearm) arm()
			sentAt = performance.now()
			socket.write(request)
		}
		const consume = eof => {
			let response
			try {
				response = parseResponse(buffer, method, eof)
			} catch (error) {
				return fail(error.message)
			}
			if (!response) {
				if (eof) fail('connection closed before the response was complete')
				return
			}
			pending = false
			clearTimeout(timer)
			const now = performance.now()
			const inWindow = now <= deadline
			handlers.onResponse(response, now - sentAt, inWindow)
			if (inWindow && !response.close) return send()
			if (inWindow) outcome = 'reconnect'
			socket.destroy()
		}
		arm()
		socket.on('connect', () => send(false))
		socket.on('data', data => {
			if (!pending) return
			buffer = buffer.length ? Buffer.concat([buffer, data]) : data
			consume(false)
		})
		socket.on('end', () => {
			if (pending) consume(true)
		})
		socket.on('error', error => fail(error.message))
		socket.on('close', () => {
			fail('connection closed before the response was complete')
			clearTimeout(timer)
			resolve(outcome)
		})
	})
}

// Keeps `connections` sockets busy until `endTime` (ms since the Unix epoch),
// one request in flight per socket, and records the latency of each response
// completed by then. Errors count even while draining, so a late failure is
// not hidden. A socket the server closes cleanly (`Connection: close`) is
// replaced; one that fails is not.
function load({ connections, method, port, request, status }, endTime) {
	const histogram = new Uint32Array(BUCKETS + 1)
	const deadline = endTime - performance.timeOrigin
	const totals = { count: 0, errors: 0 }
	const handlers = {
		onError: () => {
			totals.errors++
		},
		onResponse: (response, latencyMs, inWindow) => {
			if (response.status !== status) totals.errors++
			else if (inWindow) totals.count++
			if (inWindow)
				histogram[
					Math.min(BUCKETS, Math.floor((latencyMs * 1000) / BUCKET_US))
				]++
		},
	}
	const socketOptions = {
		deadline,
		method,
		port,
		request,
		stopAt: deadline + DRAIN_MS,
	}
	const runConnection = async () => {
		while ((await runSocket(socketOptions, handlers)) === 'reconnect');
	}
	return Promise.all(Array.from({ length: connections }, runConnection)).then(
		() => ({ ...totals, histogram })
	)
}

// Sends one request on a fresh connection and returns its response, or
// rejects if it fails or takes longer than REQUEST_TIMEOUT_MS.
export async function sendOnce(port, request, method) {
	let failure
	let response
	await runSocket(
		{ deadline: 0, method, port, request, stopAt: Number.POSITIVE_INFINITY },
		{
			onError: reason => {
				failure = reason
			},
			onResponse: result => {
				response = result
			},
		}
	)
	if (!response) throw new Error(`Preflight request failed: ${failure}`)
	return response
}

// The worker reports `ready` once loaded and starts its load when it receives
// `endTime`, so every worker stops at the same moment.
if (!isMainThread) {
	parentPort.once('message', async ({ endTime }) => {
		parentPort.postMessage(await load(workerData, endTime))
	})
	parentPort.postMessage('ready')
}

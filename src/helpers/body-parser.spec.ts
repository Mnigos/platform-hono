import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { BadRequestException, PayloadTooLargeException } from '@nestjs/common'
import type { Context } from 'hono'
import { createNodeServerRequest } from '../../tests/fixtures/node-server-request'
import type { HonoAdapterOptions, RequestSizeLimit } from '../options'
import { enforceRequestBodyLimit, parseBodyLimit } from './body-limit'
import { parseRequestBody } from './body-parser'

interface FakeRequest extends Record<string, unknown> {
	body?: unknown
	header: (name: string) => string | undefined
	method: string
	path: string
	raw: Request
	rawBody?: Buffer
}

function createContext(options: {
	bodyBytes?: Uint8Array
	bodyText?: string
	environment?: object
	headers?: Record<string, string>
	path?: string
	signal?: AbortSignal
}) {
	const headers = new Headers(options.headers)
	const bodyBytes =
		options.bodyBytes ??
		(options.bodyText === undefined
			? undefined
			: new TextEncoder().encode(options.bodyText))
	const body =
		bodyBytes === undefined
			? undefined
			: new ReadableStream({
					start(controller) {
						controller.enqueue(bodyBytes)
						controller.close()
					},
				})
	const request: FakeRequest = {
		header: name => headers.get(name) ?? undefined,
		method: bodyBytes === undefined ? 'GET' : 'POST',
		path: options.path ?? '/parse',
		raw: new Request(`http://localhost${options.path ?? '/parse'}`, {
			body,
			duplex: body ? 'half' : undefined,
			headers,
			method: bodyBytes === undefined ? 'GET' : 'POST',
			signal: options.signal,
		}),
	}

	return { env: options.environment, req: request } as unknown as Context
}

/** A context of the `GET` request `@hono/node-server` created for `incoming`. */
function createNodeContext<TIncoming extends { headers: object }>(
	incoming: TIncoming,
	outgoing?: EventEmitter
) {
	Object.assign(incoming.headers, { host: 'localhost' })
	Object.assign(incoming, { method: 'GET', rawHeaders: [], url: '/parse' })
	const ctx = createContext({ environment: { incoming, outgoing } })
	ctx.req.raw = createNodeServerRequest(incoming)
	return ctx
}

async function parse(
	ctx: Context,
	options: HonoAdapterOptions = {},
	rawBody = false,
	requestSizeLimit?: RequestSizeLimit
) {
	await enforceRequestBodyLimit(ctx, options, requestSizeLimit)
	await parseRequestBody(ctx, rawBody)
	return ctx.req as unknown as FakeRequest
}

describe('body parser helpers', () => {
	test('parses JSON request bodies and stores raw bodies from one read', async () => {
		const bodyText = JSON.stringify({ ok: true })
		const req = await parse(
			createContext({
				bodyText,
				headers: { 'content-type': 'application/json' },
			}),
			{},
			true
		)

		expect(req.body).toEqual({ ok: true })
		expect(req.rawBody).toEqual(Buffer.from(bodyText))
		await expect(req.raw.text()).resolves.toBe(bodyText)
	})

	test('preserves exact raw JSON bytes before UTF-8 decoding', async () => {
		const bodyBytes = new Uint8Array([0x22, 0x80, 0x22])
		const req = await parse(
			createContext({
				bodyBytes,
				headers: { 'content-type': 'application/json' },
			}),
			{},
			true
		)

		expect(req.body).toBe('\uFFFD')
		expect(req.rawBody).toEqual(Buffer.from(bodyBytes))
		expect(Buffer.from(await req.raw.arrayBuffer())).toEqual(
			Buffer.from(bodyBytes)
		)
	})

	test('parses text request bodies and raw bodies', async () => {
		const req = await parse(
			createContext({
				bodyText: 'hello',
				headers: { 'content-type': 'text/plain' },
			}),
			{},
			true
		)

		expect(req.body).toBe('hello')
		expect(req.rawBody).toEqual(Buffer.from('hello'))
	})

	test.each<[string, string, string]>([
		['URL-encoded', 'name=Ada', 'application/x-www-form-urlencoded'],
		[
			'multipart',
			'--test\r\nContent-Disposition: form-data; name="name"\r\n\r\nAda\r\n--test--\r\n',
			'multipart/form-data; boundary=test',
		],
	])('parses %s form bodies and raw bodies', async (_case, bodyText, contentType) => {
		const req = await parse(
			createContext({ bodyText, headers: { 'content-type': contentType } }),
			{},
			true
		)

		expect(req.body).toEqual({ name: 'Ada' })
		expect(req.rawBody).toEqual(Buffer.from(bodyText))
		await expect(req.raw.text()).resolves.toBe(bodyText)
	})

	test.each<[string, string, string, unknown]>([
		[
			'structured JSON',
			'{"ok":true}',
			'Application/Problem+JSON; charset=utf-8',
			{ ok: true },
		],
		['empty JSON', '', 'application/json', {}],
		[
			'URL-encoded',
			'name=Ada',
			'application/x-www-form-urlencoded',
			{ name: 'Ada' },
		],
		['unsupported', '<xml />', 'application/xml', undefined],
	])('handles %s request bodies', async (_case, bodyText, contentType, body) => {
		const req = await parse(
			createContext({ bodyText, headers: { 'content-type': contentType } })
		)

		expect(req.body).toEqual(body)
		await expect(req.raw.text()).resolves.toBe(bodyText)
	})
	test.each<[string, string, string, number]>([
		['unsupported content', '<xml />', 'application/xml', 3],
		['effective limit', 'hello', 'text/plain', 3],
		['zero-byte limit', 'x', 'text/plain', 0],
	])('enforces %s', async (_case, bodyText, contentType, bodyLimit) => {
		await expect(
			parse(
				createContext({
					bodyText,
					headers: { 'content-type': contentType },
				}),
				{ bodyLimit }
			)
		).rejects.toBeInstanceOf(PayloadTooLargeException)
	})

	test('exposes body-limit enforcement for skipped parsing', async () => {
		await expect(
			enforceRequestBodyLimit(
				createContext({
					bodyText: 'hello',
					headers: { 'content-type': 'application/octet-stream' },
				}),
				{ bodyLimit: 3 }
			)
		).rejects.toBeInstanceOf(PayloadTooLargeException)
	})

	test('rejects aborted form uploads as bad requests', async () => {
		const ctx = createContext({
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
		})
		ctx.req.raw = new Request('http://localhost/parse', {
			body: new ReadableStream({
				start(controller) {
					controller.error(new Error('aborted'))
				},
			}),
			duplex: 'half',
			headers: ctx.req.raw.headers,
			method: 'POST',
		} as RequestInit & { duplex: 'half' })

		await expect(parseRequestBody(ctx, false)).rejects.toBeInstanceOf(
			BadRequestException
		)
	})

	test('rejects malformed JSON and form bodies as bad requests', async () => {
		await expect(
			parse(
				createContext({
					bodyText: '{',
					headers: { 'content-type': 'application/json' },
				})
			)
		).rejects.toBeInstanceOf(BadRequestException)

		await expect(
			parse(
				createContext({
					headers: { 'content-type': 'multipart/form-data; boundary=test' },
				})
			)
		).rejects.toBeInstanceOf(BadRequestException)
	})

	test('rejects oversized bodies by content length with custom message', async () => {
		const promise = parse(
			createContext({
				bodyText: 'hello',
				headers: {
					'content-length': '5',
					'content-type': 'text/plain',
				},
			}),
			{},
			false,
			{ errorMessage: 'Too much', maxBytes: 3, path: '/parse' }
		)

		await expect(promise).rejects.toBeInstanceOf(PayloadTooLargeException)
		await expect(promise).rejects.toMatchObject({ message: 'Too much' })
	})

	test('destroys a bodyless Node request with an oversized length only after the response is sent', async () => {
		const destroy = vi.fn()
		const pause = vi.fn()
		const outgoing = Object.assign(new EventEmitter(), {
			destroyed: false,
			writableFinished: false,
		})
		const ctx = createNodeContext(
			{ destroy, headers: { 'content-length': '1000000000' }, pause },
			outgoing
		)

		await expect(
			enforceRequestBodyLimit(ctx, { bodyLimit: 3 })
		).rejects.toBeInstanceOf(PayloadTooLargeException)
		expect(pause).toHaveBeenCalledOnce()
		expect(destroy).not.toHaveBeenCalled()

		outgoing.emit('finish')
		expect(destroy).toHaveBeenCalled()
	})

	function createStreamedNodeContext(httpVersionMajor: number) {
		const incoming = Object.assign(new Readable({ read: () => undefined }), {
			headers: { 'transfer-encoding': 'chunked' },
			httpVersionMajor,
		})
		const outgoing = Object.assign(new EventEmitter(), {
			destroyed: false,
			headersSent: false,
			setHeader: vi.fn(),
			writableFinished: false,
		})
		const ctx = createNodeContext(incoming, outgoing)
		incoming.push('xxxx')
		return { ctx, incoming, outgoing }
	}

	test('pauses a streamed HTTP/2 Node body over the limit and destroys it on outgoing finish', async () => {
		const { ctx, incoming, outgoing } = createStreamedNodeContext(2)
		const pause = vi.spyOn(incoming, 'pause')
		const destroy = vi.spyOn(incoming, 'destroy')

		await expect(
			enforceRequestBodyLimit(ctx, { bodyLimit: 3 })
		).rejects.toBeInstanceOf(PayloadTooLargeException)
		expect(pause).toHaveBeenCalled()
		expect(destroy).not.toHaveBeenCalled()
		expect(outgoing.setHeader).not.toHaveBeenCalled()

		outgoing.emit('finish')
		expect(destroy).toHaveBeenCalledOnce()
		expect(outgoing.listenerCount('finish')).toBe(0)
		expect(outgoing.listenerCount('close')).toBe(0)
	})

	test('drains a streamed HTTP/1.x Node body over the limit with Connection: close, until 500 ms after the response', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const { ctx, incoming, outgoing } = createStreamedNodeContext(1)
			const destroy = vi.spyOn(incoming, 'destroy')

			await expect(
				enforceRequestBodyLimit(ctx, { bodyLimit: 3 })
			).rejects.toBeInstanceOf(PayloadTooLargeException)
			expect(outgoing.setHeader).toHaveBeenCalledWith('connection', 'close')
			// The stream flows once the iterator let go of it.
			await new Promise(resolve => setImmediate(resolve))
			expect(incoming.isPaused()).toBe(false)

			outgoing.emit('finish')
			expect(destroy).not.toHaveBeenCalled()
			vi.advanceTimersByTime(500)
			expect(destroy).toHaveBeenCalledOnce()
			expect(incoming.listenerCount('data')).toBe(0)
			expect(outgoing.listenerCount('finish')).toBe(0)
			expect(outgoing.listenerCount('close')).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	test('destroys a drained HTTP/1.x Node body at once when the response closes unsent', async () => {
		const { ctx, incoming, outgoing } = createStreamedNodeContext(1)
		const destroy = vi.spyOn(incoming, 'destroy')

		await expect(
			enforceRequestBodyLimit(ctx, { bodyLimit: 3 })
		).rejects.toBeInstanceOf(PayloadTooLargeException)
		outgoing.emit('close')

		expect(destroy).toHaveBeenCalledOnce()
		expect(incoming.listenerCount('data')).toBe(0)
		expect(outgoing.listenerCount('finish')).toBe(0)
	})

	test('destroys a bodyless Node request at once without a pending response', async () => {
		const destroy = vi.fn()
		const ctx = createNodeContext({
			destroy,
			headers: { 'content-length': '1000000000' },
			pause: vi.fn(),
		})

		await expect(
			enforceRequestBodyLimit(ctx, { bodyLimit: 3 })
		).rejects.toBeInstanceOf(PayloadTooLargeException)
		expect(destroy).toHaveBeenCalledOnce()
	})

	test.each([
		{ bodyLimit: false } as const,
		{},
	])('rejects a declared length above Number.MAX_SAFE_INTEGER with %o', async options => {
		const ctx = createContext({
			bodyText: 'x',
			headers: { 'content-length': '9007199254740993' },
		})

		await expect(enforceRequestBodyLimit(ctx, options)).rejects.toBeInstanceOf(
			PayloadTooLargeException
		)
	})

	test('keeps unlimited bodies unchecked when their length is safe', () => {
		const ctx = createContext({
			bodyText: 'x',
			headers: { 'content-length': '1' },
		})

		expect(enforceRequestBodyLimit(ctx, { bodyLimit: false })).toBeUndefined()
	})

	test('ignores invalid content length values before body limit enforcement', async () => {
		const req = await parse(
			createContext({
				bodyText: 'hello',
				headers: {
					'content-length': 'invalid',
					'content-type': 'text/plain',
				},
			}),
			{ bodyLimit: false },
			false,
			{ maxBytes: 10, path: '/parse' }
		)

		expect(req.body).toBe('hello')
	})

	test('uses default payload-too-large messages when no custom message is provided', async () => {
		await expect(
			parse(
				createContext({
					bodyText: 'hello',
					headers: {
						'content-length': '5',
						'content-type': 'text/plain',
					},
				}),
				{ bodyLimit: false },
				false,
				{ maxBytes: 3, path: '/parse' }
			)
		).rejects.toMatchObject({ message: 'Payload too large' })
	})

	test('preserves the source abort signal when rebuilding a request', async () => {
		const controller = new AbortController()
		const req = await parse(
			createContext({
				bodyText: 'hello',
				headers: { 'content-type': 'text/plain' },
				signal: controller.signal,
			})
		)

		expect(req.raw.signal.aborted).toBe(false)
		controller.abort()
		expect(req.raw.signal.aborted).toBe(true)
	})

	test.each<[string, HonoAdapterOptions, RequestSizeLimit | undefined]>([
		['route-specific override', {}, { maxBytes: 10, path: '/parse' }],
		['disabled global limit', { bodyLimit: false }, undefined],
		['default global limit', {}, undefined],
	])('parses within the %s', async (_case, options, requestSizeLimit) => {
		const req = await parse(
			createContext({
				bodyText: 'hello',
				headers: { 'content-type': 'text/plain' },
			}),
			options,
			false,
			requestSizeLimit
		)

		expect(req.body).toBe('hello')
	})

	test('caps the body limit by a lower parser limit', async () => {
		const ctx = createContext({
			bodyText: 'hello',
			headers: {
				'content-length': '5',
				'content-type': 'text/plain',
			},
		})

		await expect(
			enforceRequestBodyLimit(ctx, {}, undefined, 'text/plain', 3)
		).rejects.toBeInstanceOf(PayloadTooLargeException)
	})

	test.each<[string, Record<string, string>]>([
		['without a Content-Length', {}],
		[
			'with a Content-Length the server did not frame',
			{ 'content-length': '1' },
		],
	])('uses unknown size in parser limit errors %s', async (_case, headers) => {
		const ctx = createContext({
			bodyText: '123456789',
			headers: { 'content-type': 'text/plain', ...headers },
		})

		await expect(
			enforceRequestBodyLimit(ctx, {}, undefined, 'text/plain', 3)
		).rejects.toMatchObject({
			message:
				'Body size exceeded: 3 bytes. Size: unknown bytes. Method: POST. Path: /parse',
		})
	})

	test('never raises the body limit with a higher parser limit', async () => {
		const ctx = createContext({
			bodyText: 'hello',
			headers: { 'content-type': 'text/plain' },
		})

		await expect(
			enforceRequestBodyLimit(
				ctx,
				{ bodyLimit: 3 },
				undefined,
				'text/plain',
				100
			)
		).rejects.toMatchObject({ message: 'Payload too large' })
	})

	test('keeps the route limit message when a parser limit ties it', async () => {
		const ctx = createContext({
			bodyText: 'hello',
			headers: { 'content-type': 'text/plain' },
		})

		await expect(
			enforceRequestBodyLimit(
				ctx,
				{},
				{ errorMessage: 'Route too large', maxBytes: 3, path: '/parse' },
				'text/plain',
				3
			)
		).rejects.toMatchObject({ message: 'Route too large' })
	})

	test('applies a parser limit when the global body limit is disabled', async () => {
		const ctx = createContext({
			bodyText: 'hello',
			headers: { 'content-type': 'text/plain' },
		})

		await expect(
			enforceRequestBodyLimit(
				ctx,
				{ bodyLimit: false },
				undefined,
				'text/plain',
				3
			)
		).rejects.toBeInstanceOf(PayloadTooLargeException)
	})

	test.each([
		'10abc',
		'-1',
		'10, 999999',
		' 10',
		'1e3',
	])('counts the body instead of trusting Content-Length %j', async contentLength => {
		const ctx = createContext({
			bodyText: 'x'.repeat(20),
			headers: {
				'content-length': contentLength,
				'content-type': 'text/plain',
			},
		})

		await expect(
			enforceRequestBodyLimit(ctx, { bodyLimit: 15 })
		).rejects.toBeInstanceOf(PayloadTooLargeException)
	})

	test('rejects a declared Content-Length above Number.MAX_SAFE_INTEGER', async () => {
		const ctx = createContext({
			bodyText: 'x',
			headers: {
				'content-length': '9007199254740993',
				'content-type': 'text/plain',
			},
		})

		await expect(
			enforceRequestBodyLimit(ctx, { bodyLimit: Number.MAX_SAFE_INTEGER })
		).rejects.toBeInstanceOf(PayloadTooLargeException)
	})

	test.each([
		-1,
		Number.NaN,
		Number.POSITIVE_INFINITY,
	])('rejects the invalid numeric body parser limit %s', limit => {
		expect(() => parseBodyLimit(limit)).toThrow(
			`Invalid body parser limit: ${limit}`
		)
	})

	test.each([
		`1${'0'.repeat(400)}pb`,
		`${'9'.repeat(400)}`,
	])('rejects the string body parser limit %s that overflows to Infinity', limit => {
		expect(() => parseBodyLimit(limit)).toThrow(
			`Invalid body parser limit: ${limit}`
		)
	})

	test('accepts zero and fractional numeric body parser limits', () => {
		expect(parseBodyLimit(0)).toBe(0)
		expect(parseBodyLimit(1.5)).toBe(1.5)
	})
})

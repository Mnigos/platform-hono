import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import {
	HttpException,
	Logger,
	type NestApplicationOptions,
} from '@nestjs/common'
import type { Context } from 'hono'
import { createNodeServerRequest } from '../../tests/fixtures/node-server-request'
import {
	drainIncoming,
	type NodeRequestEnvironment,
} from '../helpers/body-reading'
import { getNestHonoRequest } from '../helpers/request'
import { HonoAdapter } from '../hono-adapter'
import type { HonoAdapterOptions } from '../options'
import { getNestRequest } from './nest-request'
import { guardRequestMetadata } from './request-metadata'
import { REQUEST_STATE, type RequestState } from './request-state-core'

beforeEach(() => {
	vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
	vi.restoreAllMocks()
})

interface HeadersRequest {
	headers: Record<string, string>
}

function getState(ctx: Context) {
	return (ctx.req as Context['req'] & { [REQUEST_STATE]: RequestState })[
		REQUEST_STATE
	]
}

/** A direct, unframed `POST` whose body arrives in `chunks`. */
function postChunks(
	adapter: HonoAdapter,
	path: string,
	chunks: Uint8Array[],
	contentType = 'application/json'
) {
	return adapter.hono.request(path, {
		body: new ReadableStream({
			start(controller) {
				for (const chunk of chunks) controller.enqueue(chunk)
				controller.close()
			},
		}),
		duplex: 'half',
		headers: { 'content-type': contentType },
		method: 'POST',
	} as RequestInit & { duplex: 'half' })
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/**
 * `ctx.env` of a chunked `@hono/node-server` request whose body arrives in
 * `chunks` on Node's `IncomingMessage`, or on `body` when given.
 */
function createChunkedNodeEnv(
	chunks: string[],
	httpVersionMajor = 1,
	body: Readable = Readable.from(
		chunks.map(chunk => Buffer.from(chunk)),
		// Destroyed only by the adapter, so the spies see who destroyed it.
		{ autoDestroy: false }
	),
	headers: Record<string, string> = { 'transfer-encoding': 'chunked' }
) {
	const allHeaders: Record<string, string> = {
		'content-type': 'application/json',
		host: 'localhost',
		...headers,
	}
	const incoming = Object.assign(body, {
		headers: allHeaders,
		httpVersionMajor,
		method: 'POST',
		rawHeaders: Object.entries(allHeaders).flat(),
		url: '/echo',
	})
	const outgoing = Object.assign(new EventEmitter(), {
		destroyed: false,
		headersSent: false,
		setHeader: vi.fn(),
		writableFinished: false,
	})
	return { incoming, outgoing }
}

/** Sends the `@hono/node-server` request of `env` through the adapter. */
function postNodeRequest(
	adapter: HonoAdapter,
	env: ReturnType<typeof createChunkedNodeEnv>,
	request = createNodeServerRequest(env.incoming, env.outgoing)
) {
	return adapter.hono.request(request, undefined, env)
}

function hasSymbol(target: object, description: string) {
	return Object.getOwnPropertySymbols(target).some(
		symbol => symbol.description === description
	)
}

/** An adapter answering errors with their status, and `/echo` with `{}`. */
function createLimitedAdapter(bodyLimit: number) {
	const adapter = new HonoAdapter({ bodyLimit })
	adapter.initHttpServer({})
	adapter.setErrorHandler((error, _req, ctx) => {
		if (!(error instanceof HttpException)) throw error
		adapter.status(ctx, error.getStatus())
		adapter.reply(ctx, error.getResponse())
	})
	adapter.post('/echo', (_req, ctx) => {
		adapter.reply(ctx, {})
	})
	return adapter
}

/** A Fetch request with a different body than Node's, to tell them apart. */
function postWithNodeEnv(adapter: HonoAdapter, env: object) {
	return adapter.hono.request(
		'/echo',
		{
			body: '{"from":"fetch"}',
			headers: { 'content-type': 'application/json' },
			method: 'POST',
		},
		env
	)
}

describe('single-pass request bodies', () => {
	test('parses an unframed body from the bytes the body limits read, without reading it again', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		let pending: boolean | undefined
		let buffered: string | undefined
		adapter.post('/echo', async (req, ctx) => {
			const state = getState(ctx)
			pending = state.pendingRawRequest !== undefined
			buffered = new TextDecoder().decode(state.bufferedBody)
			adapter.reply(ctx, {
				body: getNestHonoRequest(req).body,
				replay: await ctx.req.raw.text(),
			})
		})
		const arrayBuffer = vi.spyOn(Request.prototype, 'arrayBuffer')

		const response = await postChunks(adapter, '/echo', [
			encoder.encode('{"a":'),
			encoder.encode('1}'),
		])

		await expect(response.json()).resolves.toEqual({
			body: { a: 1 },
			replay: '{"a":1}',
		})
		expect(arrayBuffer).not.toHaveBeenCalled()
		expect(pending).toBe(true)
		expect(buffered).toBe('{"a":1}')
	})

	test('never exposes the rest of a shared buffer a single body chunk views', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({ rawBody: true })
		let rawBody: Buffer | undefined
		adapter.post('/echo', (req, ctx) => {
			rawBody = getNestHonoRequest(req).rawBody
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})
		const pool = encoder.encode('secret-before{"a":1}secret-after')
		const view = pool.subarray(13, 20)

		const response = await postChunks(adapter, '/echo', [view])

		await expect(response.json()).resolves.toEqual({ body: { a: 1 } })
		expect(rawBody?.toString()).toBe('{"a":1}')
		expect(rawBody?.buffer.byteLength).toBe(7)
		expect(rawBody?.buffer).not.toBe(pool.buffer)
	})

	test('drops the buffered body when middleware replaces ctx.req.raw', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		const observed: unknown[] = []
		adapter.hono.use('/echo', async (ctx, next) => {
			observed.push(decoder.decode(getState(ctx).bufferedBody))
			ctx.req.raw = new Request('http://localhost/echo', {
				body: '{"replaced":true}',
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			await next()
		})
		adapter.post('/echo', (req, ctx) => {
			// The replacement's own bytes, read again for its limits.
			observed.push(decoder.decode(getState(ctx).bufferedBody))
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})

		const response = await postChunks(adapter, '/echo', [
			encoder.encode('{"original":true}'),
		])

		expect(observed).toEqual(['{"original":true}', '{"replaced":true}'])
		await expect(response.json()).resolves.toEqual({
			body: { replaced: true },
		})
	})

	test.each<[string, HonoAdapterOptions, NestApplicationOptions, boolean]>([
		['a parser reads', {}, {}, true],
		['skipBodyParserFor skips', { skipBodyParserFor: ['/echo'] }, {}, false],
		['bodyParser: false skips', {}, { bodyParser: false }, false],
	])('keeps the bytes of a framed body only when %s it', async (_case, adapterOptions, nestOptions, isKept) => {
		const adapter = new HonoAdapter(adapterOptions)
		adapter.initHttpServer(nestOptions)
		const kept: (string | undefined)[] = []
		const record = (ctx: Context) => {
			const { bufferedBody } = getState(ctx)
			kept.push(bufferedBody && decoder.decode(bufferedBody))
		}
		adapter.hono.use('/echo', async (ctx, next) => {
			record(ctx)
			ctx.req.raw = new Request('http://localhost/echo', { method: 'POST' })
			await next()
		})
		adapter.post('/echo', (_req, ctx) => {
			record(ctx)
			adapter.reply(ctx, 'ok')
		})
		const env = createChunkedNodeEnv(['{"a":1}'], 1, undefined, {
			'content-length': '7',
		})

		const response = await postNodeRequest(adapter, env)

		expect(response.status).toBe(200)
		expect(kept).toEqual([isKept ? '{"a":1}' : undefined, undefined])
	})

	test('never parses the read bytes for a replacement without a body', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		adapter.hono.use('/echo', async (ctx, next) => {
			ctx.req.raw = new Request('http://localhost/echo', {
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			await next()
		})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, {
				body: getNestHonoRequest(req).body,
				buffered: decoder.decode(getState(ctx).bufferedBody),
			})
		})

		const response = await postChunks(adapter, '/echo', [
			encoder.encode('{"original":true}'),
		])

		await expect(response.json()).resolves.toEqual({
			body: {},
			buffered: '',
		})
	})

	test('reads request metadata without creating the unread copy', async () => {
		const adapter = new HonoAdapter({ trustProxy: true })
		adapter.initHttpServer({})
		let metadata: unknown
		adapter.hono.use('/echo', async (ctx, next) => {
			const state = getState(ctx)
			const nestRequest = getNestRequest(ctx.req) as unknown as {
				headers: Record<string, string>
				ip?: string
				query: Record<string, string>
			}
			metadata = {
				header: nestRequest.headers['x-test'],
				hostname: adapter.getRequestHostname(nestRequest as never),
				ip: nestRequest.ip,
				method: adapter.getRequestMethod(nestRequest as never),
				query: { ...nestRequest.query },
				url: adapter.getRequestUrl(nestRequest as never),
				pending: state.pendingRawRequest !== undefined,
			}
			await next()
		})
		adapter.post('/echo', async (_req, ctx) => {
			const state = getState(ctx)
			const pending = state.pendingRawRequest !== undefined
			adapter.reply(ctx, { json: await ctx.req.raw.json(), pending })
		})

		const response = await adapter.hono.request('/echo?a=1', {
			body: '{"a":1}',
			headers: {
				'content-type': 'application/json',
				host: 'api.test',
				'x-forwarded-for': '203.0.113.7',
				'x-test': 'yes',
			},
			method: 'POST',
		})

		await expect(response.json()).resolves.toEqual({
			json: { a: 1 },
			pending: true,
		})
		expect(metadata).toEqual({
			header: 'yes',
			hostname: 'api.test',
			ip: '203.0.113.7',
			method: 'POST',
			pending: true,
			query: { a: '1' },
			url: '/echo?a=1',
		})
	})

	test('lets Hono read request metadata from a guarded request without creating the unread copy', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		let metadata: unknown
		adapter.hono.use('/echo', async (ctx, next) => {
			guardRequestMetadata(ctx)
			const state = getState(ctx)
			metadata = {
				allHeaders: ctx.req.header(),
				contentType: ctx.req.header('Content-Type'),
				method: ctx.req.method,
				nestHeader: (getNestRequest(ctx.req).header as (n: string) => string)(
					'x-test'
				),
				pending: state.pendingRawRequest !== undefined,
				url: ctx.req.url,
			}
			await next()
		})
		adapter.post('/echo', async (_req, ctx) => {
			const json = await ctx.req.raw.json()
			// Once created, the guarded fields read the created copy.
			adapter.reply(ctx, { json, url: ctx.req.url })
		})

		const response = await adapter.hono.request('/echo?a=1', {
			body: '{"a":1}',
			headers: { 'content-type': 'application/json', 'x-test': 'yes' },
			method: 'POST',
		})

		await expect(response.json()).resolves.toEqual({
			json: { a: 1 },
			url: 'http://localhost/echo?a=1',
		})
		expect(metadata).toEqual({
			allHeaders: { 'content-type': 'application/json', 'x-test': 'yes' },
			contentType: 'application/json',
			method: 'POST',
			nestHeader: 'yes',
			pending: true,
			url: 'http://localhost/echo?a=1',
		})
	})

	test('parses a buffered body whose unread copy middleware read before deferred parsing', async () => {
		const adapter = new HonoAdapter()
		const reads: string[] = []
		// Registered before initHttpServer(), so the default parsers run after it.
		adapter.hono.use('/echo', async (ctx, next) => {
			reads.push(await ctx.req.raw.text())
			await next()
		})
		adapter.initHttpServer({})
		adapter.post('/echo', async (req, ctx) => {
			adapter.reply(ctx, {
				body: getNestHonoRequest(req).body,
				replay: await ctx.req.raw.text(),
			})
		})

		const response = await postChunks(adapter, '/echo', [
			encoder.encode('{"a":'),
			encoder.encode('2}'),
		])

		expect(reads).toEqual(['{"a":2}'])
		await expect(response.json()).resolves.toEqual({
			body: { a: 2 },
			replay: '{"a":2}',
		})
	})

	test('reads a Node.js body from IncomingMessage, not the Fetch body stream', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({ rawBody: true })
		adapter.post('/echo', async (req, ctx) => {
			adapter.reply(ctx, {
				body: getNestHonoRequest(req).body,
				rawBody: getNestHonoRequest(req).rawBody?.toString(),
				replay: await ctx.req.raw.text(),
			})
		})
		const env = createChunkedNodeEnv(['{"from":', '"node"}'])
		const iterator = vi.spyOn(env.incoming, 'iterator')
		const request = createNodeServerRequest(env.incoming, env.outgoing)

		const response = await postNodeRequest(adapter, env, request)

		await expect(response.json()).resolves.toEqual({
			body: { from: 'node' },
			rawBody: '{"from":"node"}',
			replay: '{"from":"node"}',
		})
		expect(iterator).toHaveBeenCalledOnce()
		expect(hasSymbol(request, 'requestCache')).toBe(false)
		expect(env.incoming.readableEnded).toBe(true)
		expect(env.outgoing.setHeader).not.toHaveBeenCalled()
	})

	test('reads the body of a native Fetch request from Fetch, never the Node.js transport of ctx.env', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})
		const env = createChunkedNodeEnv(['{"from":"node"}'])
		const iterator = vi.spyOn(env.incoming, 'iterator')

		const response = await postWithNodeEnv(adapter, env)

		await expect(response.json()).resolves.toEqual({ body: { from: 'fetch' } })
		expect(iterator).not.toHaveBeenCalled()
		expect(env.incoming.readableDidRead).toBe(false)
	})

	test.each([
		[
			'an incoming.rawBody',
			(env: ReturnType<typeof createChunkedNodeEnv>) =>
				Object.assign(env.incoming, {
					rawBody: Buffer.from('{"from":"fetch"}'),
				}),
		],
		[
			'an encoding set on IncomingMessage',
			(env: ReturnType<typeof createChunkedNodeEnv>) =>
				env.incoming.setEncoding('utf8'),
		],
	])('reads a @hono/node-server body with %s from its Fetch stream', async (_name, prepare) => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		adapter.post('/echo', async (req, ctx) => {
			adapter.reply(ctx, {
				body: getNestHonoRequest(req).body,
				replay: await ctx.req.raw.text(),
			})
		})
		const env = createChunkedNodeEnv(['{"from":', '"fetch"}'])
		prepare(env)
		const iterator = vi.spyOn(env.incoming, 'iterator')

		const response = await postNodeRequest(adapter, env)

		await expect(response.json()).resolves.toEqual({
			body: { from: 'fetch' },
			replay: '{"from":"fetch"}',
		})
		expect(iterator).not.toHaveBeenCalled()
	})

	test('reads the body of a @hono/node-server request whose Fetch request was created from its Fetch stream', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})
		const env = createChunkedNodeEnv(['{"from":', '"cache"}'])
		const iterator = vi.spyOn(env.incoming, 'iterator')
		const request = createNodeServerRequest(env.incoming, env.outgoing)
		// Reading `body` creates the Fetch request, which then owns the body.
		expect(request.body).not.toBeNull()

		const response = await postNodeRequest(adapter, env, request)

		await expect(response.json()).resolves.toEqual({ body: { from: 'cache' } })
		expect(hasSymbol(request, 'requestCache')).toBe(true)
		expect(iterator).not.toHaveBeenCalled()
	})

	test.each([
		// Past the drain limit: none of it is read.
		[1, String(64 * 1024 * 1024 + 1), true],
		// HTTP/2 ends only the stream.
		[2, '1000', false],
	])('refuses a declared length over the limit on Node.js HTTP/%i unread, on IncomingMessage (Content-Length %s)', async (httpVersionMajor, contentLength, connectionClose) => {
		const adapter = createLimitedAdapter(4)
		const body = new Readable({ read: () => undefined })
		const env = createChunkedNodeEnv([], httpVersionMajor, body, {
			'content-length': contentLength,
		})
		const pause = vi.spyOn(env.incoming, 'pause')
		const destroy = vi.spyOn(env.incoming, 'destroy')
		const request = createNodeServerRequest(env.incoming, env.outgoing)

		const response = await postNodeRequest(adapter, env, request)

		expect(response.status).toBe(413)
		expect(pause).toHaveBeenCalled()
		expect(hasSymbol(request, 'requestCache')).toBe(false)
		if (connectionClose)
			expect(env.outgoing.setHeader).toHaveBeenCalledWith('connection', 'close')
		else expect(env.outgoing.setHeader).not.toHaveBeenCalled()
		expect(destroy).not.toHaveBeenCalled()
		env.outgoing.emit('finish')
		expect(destroy).toHaveBeenCalledOnce()
	})

	test('drains a declared length over the limit on Node.js HTTP/1 within the drain limit, on IncomingMessage', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const adapter = createLimitedAdapter(4)
			const body = new Readable({ read: () => undefined })
			const env = createChunkedNodeEnv([], 1, body, {
				'content-length': '1000',
			})
			const destroy = vi.spyOn(env.incoming, 'destroy')
			const request = createNodeServerRequest(env.incoming, env.outgoing)

			const response = await postNodeRequest(adapter, env, request)
			body.push(Buffer.alloc(1000))

			expect(response.status).toBe(413)
			expect(hasSymbol(request, 'requestCache')).toBe(false)
			expect(env.outgoing.setHeader).toHaveBeenCalledWith('connection', 'close')
			expect(env.incoming.isPaused()).toBe(false)
			env.outgoing.emit('finish')
			expect(destroy).not.toHaveBeenCalled()
			vi.advanceTimersByTime(500)
			// The client never ended the body: it is destroyed after the drain.
			expect(destroy).toHaveBeenCalledOnce()
			expect(env.incoming.listenerCount('data')).toBe(0)
		} finally {
			vi.useRealTimers()
		}
	})

	test('drains the rest of a Node.js HTTP/1.x body over the limit, and says Connection: close', async () => {
		const adapter = createLimitedAdapter(4)
		const env = createChunkedNodeEnv(['{"a":', '"too long"}', '"more"'])
		const destroy = vi.spyOn(env.incoming, 'destroy')

		const response = await postNodeRequest(adapter, env)
		env.outgoing.emit('finish')
		if (!env.incoming.readableEnded)
			await new Promise(resolve => env.incoming.once('end', resolve))

		expect(response.status).toBe(413)
		expect(env.incoming.readableEnded).toBe(true)
		expect(env.outgoing.setHeader).toHaveBeenCalledWith('connection', 'close')
		expect(destroy).not.toHaveBeenCalled()
		expect(env.incoming.listenerCount('data')).toBe(0)
		expect(env.incoming.listenerCount('end')).toBe(0)
	})

	test('keeps reading the socket after the Connection: close response until the drained body ends', async () => {
		const adapter = createLimitedAdapter(4)
		const body = new Readable({ read: () => undefined })
		body.push('{"a":"too long"}')
		const env = createChunkedNodeEnv([], 1, body)
		const destroySoon = vi.fn()
		const socket = { destroySoon, end: vi.fn() }
		Object.assign(env.incoming, { socket })

		const response = await postNodeRequest(adapter, env)
		// What Node.js does once a `Connection: close` response is sent.
		socket.destroySoon()

		expect(response.status).toBe(413)
		expect(socket.end).toHaveBeenCalledOnce()
		expect(destroySoon).not.toHaveBeenCalled()
		body.push(null)
		await new Promise(resolve => env.incoming.once('end', resolve))
		expect(destroySoon).toHaveBeenCalledOnce()
	})

	test.each([
		'inherited',
		'own',
	])('puts an %s socket.destroySoon() back after the drain', async kind => {
		const adapter = createLimitedAdapter(4)
		const body = new Readable({ read: () => undefined })
		body.push('{"a":"too long"}')
		const env = createChunkedNodeEnv([], 1, body)
		const destroySoon = vi.fn()
		const socket: { destroySoon: () => void; end: () => void } =
			kind === 'own'
				? { destroySoon, end: vi.fn() }
				: Object.assign(Object.create({ destroySoon }), { end: vi.fn() })
		const before = Object.getOwnPropertyDescriptor(socket, 'destroySoon')
		Object.assign(env.incoming, { socket })

		await postNodeRequest(adapter, env)
		expect(socket.destroySoon).not.toBe(destroySoon)
		body.push(null)
		await new Promise(resolve => env.incoming.once('end', resolve))

		expect(Object.getOwnPropertyDescriptor(socket, 'destroySoon')).toEqual(
			before
		)
		expect(socket.destroySoon).toBe(destroySoon)
		expect(destroySoon).not.toHaveBeenCalled()
	})

	test('starts the drain only once everything that ends it listens', () => {
		const env = createChunkedNodeEnv(
			[],
			1,
			new Readable({ read: () => undefined })
		)
		const added: string[] = []
		env.incoming.on('newListener', event => added.push(`incoming ${event}`))
		env.outgoing.on('newListener', event => added.push(`outgoing ${event}`))

		drainIncoming(env as unknown as NodeRequestEnvironment)

		expect(added.at(-1)).toBe('incoming data')
		expect(added.slice(0, -1).sort()).toEqual([
			'incoming close',
			'incoming end',
			'incoming error',
			'outgoing close',
			'outgoing finish',
		])
		env.incoming.destroy()
	})

	test('counts the drained bytes, not characters, of a body with an encoding set', async () => {
		const body = new Readable({ read: () => undefined })
		body.setEncoding('utf8')
		const env = createChunkedNodeEnv([], 1, body)

		drainIncoming(env as unknown as NodeRequestEnvironment)
		// 22 Mi characters of 3 bytes each: 66 MiB.
		body.push('€'.repeat(22 * 1024 * 1024))
		await new Promise(resolve => setImmediate(resolve))

		expect(env.incoming.listenerCount('data')).toBe(0)
		expect(env.incoming.isPaused()).toBe(true)
	})

	test.each([
		['a declared length', { 'content-length': '1000' }],
		['a counted body', {}],
	])('leaves the connection alone when a request middleware put in place of a Node.js GET is over the limit by %s', async (_case, headers) => {
		const adapter = createLimitedAdapter(4)
		adapter.use('/echo', (_req: unknown, ctx: Context, next: () => void) => {
			ctx.req.raw = new Request('http://localhost/echo', {
				body: 'x'.repeat(1000),
				headers: { 'content-type': 'text/plain', ...headers },
				method: 'POST',
			})
			next()
		})
		adapter.get('/echo', (_req, ctx) => {
			adapter.reply(ctx, {})
		})
		const env = createChunkedNodeEnv(
			[],
			1,
			new Readable({ read: () => undefined }),
			{}
		)
		Object.assign(env.incoming, { method: 'GET' })
		const destroy = vi.spyOn(env.incoming, 'destroy')
		const pause = vi.spyOn(env.incoming, 'pause')
		const resume = vi.spyOn(env.incoming, 'resume')

		const response = await postNodeRequest(adapter, env)
		env.outgoing.emit('finish')

		expect(response.status).toBe(413)
		expect(env.outgoing.setHeader).not.toHaveBeenCalled()
		expect(destroy).not.toHaveBeenCalled()
		expect(pause).not.toHaveBeenCalled()
		expect(resume).not.toHaveBeenCalled()
	})

	test.each([
		['its declared length', { 'content-length': '9' }],
		['the bytes read', {}],
	])('rejects a cloned request over the limit by %s without waiting for the clone', async (_case, headers) => {
		const adapter = createLimitedAdapter(4)
		const request = new Request('http://localhost/echo', {
			body: '{"a":123}',
			headers: { 'content-type': 'application/json', ...headers },
			method: 'POST',
		})
		const clone = request.clone()

		const response = await Promise.race([
			adapter.hono.request(request),
			new Promise<undefined>(resolve => setTimeout(resolve, 1000)),
		])

		expect(response?.status).toBe(413)
		await expect(clone.text()).resolves.toBe('{"a":123}')
	})

	test('leaves the connection of a native Request without a body alone', async () => {
		const adapter = createLimitedAdapter(4)
		const env = createChunkedNodeEnv(['too long'])
		const destroy = vi.spyOn(env.incoming, 'destroy')

		const response = await adapter.hono.request(
			'/echo',
			{ headers: { 'content-length': '1000' }, method: 'POST' },
			env
		)
		env.outgoing.emit('finish')

		expect(response.status).toBe(413)
		expect(env.outgoing.setHeader).not.toHaveBeenCalled()
		expect(destroy).not.toHaveBeenCalled()
	})

	test('trusts the framing Content-Length over an edited one with bodyLimit: false', async () => {
		const adapter = new HonoAdapter({ bodyLimit: false })
		adapter.initHttpServer({})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})
		const env = createChunkedNodeEnv(['{"a":1}'], 1, undefined, {
			'content-length': '7',
		})
		const request = createNodeServerRequest(env.incoming, env.outgoing)
		request.headers.set('content-length', '9007199254740993')

		const response = await postNodeRequest(adapter, env, request)

		await expect(response.json()).resolves.toEqual({ body: { a: 1 } })
	})

	test('keeps middleware edits to req.headers when the unread copy is created', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		adapter.hono.use('/echo', async (ctx, next) => {
			const { headers } = getNestRequest(ctx.req) as unknown as HeadersRequest
			headers['x-custom'] = 'added-in-middleware'
			await next()
		})
		const seen: unknown[] = []
		adapter.post('/echo', (req, ctx) => {
			const request = req as unknown as HeadersRequest
			const before = request.headers
			const wasPending = getState(ctx).pendingRawRequest !== undefined
			const isPending = () => getState(ctx).pendingRawRequest !== undefined
			seen.push(before['x-custom'], wasPending)
			expect(ctx.req.raw).toBeInstanceOf(Request)
			seen.push(request.headers['x-custom'], isPending())
			expect(request.headers).toBe(before)
			ctx.req.raw = new Request(ctx.req.raw, { headers: { 'x-new': 'yes' } })
			seen.push(request.headers['x-custom'], request.headers['x-new'])
			adapter.reply(ctx, {})
		})

		const response = await postChunks(adapter, '/echo', [
			encoder.encode('{"a":1}'),
		])

		expect(response.status).toBe(200)
		expect(seen).toEqual([
			'added-in-middleware',
			true,
			'added-in-middleware',
			false,
			undefined,
			'yes',
		])
	})

	test('destroys a Node.js HTTP/1.x body over the limit that does not end soon after the response', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
		try {
			const adapter = createLimitedAdapter(4)
			const body = new Readable({ read: () => undefined })
			body.push('{"a":"too long"}')
			const env = createChunkedNodeEnv([], 1, body)
			const destroy = vi.spyOn(env.incoming, 'destroy')

			const response = await postNodeRequest(adapter, env)
			body.push('still sending')
			env.outgoing.emit('finish')
			expect(destroy).not.toHaveBeenCalled()
			vi.advanceTimersByTime(500)

			expect(response.status).toBe(413)
			expect(destroy).toHaveBeenCalledOnce()
		} finally {
			vi.useRealTimers()
		}
	})

	test('closes the connection after a Node.js HTTP/1.x body that goes on past the drain limit', async () => {
		const adapter = createLimitedAdapter(4)
		const body = new Readable({ read: () => undefined })
		body.push('{"a":"too long"}')
		const env = createChunkedNodeEnv([], 1, body)
		const destroy = vi.spyOn(env.incoming, 'destroy')

		const response = await postNodeRequest(adapter, env)
		body.push(Buffer.alloc(64 * 1024 * 1024 + 1))
		await new Promise(resolve => setImmediate(resolve))

		expect(response.status).toBe(413)
		expect(env.outgoing.setHeader).toHaveBeenCalledWith('connection', 'close')
		expect(env.incoming.isPaused()).toBe(true)
		expect(env.incoming.listenerCount('data')).toBe(0)
		expect(destroy).not.toHaveBeenCalled()
		env.outgoing.emit('finish')
		expect(destroy).toHaveBeenCalledOnce()
	})

	test('ends a Node.js HTTP/2 body over the limit with its stream, without Connection: close', async () => {
		const adapter = createLimitedAdapter(4)
		const env = createChunkedNodeEnv(['{"a":', '"too long"}'], 2)
		const destroy = vi.spyOn(env.incoming, 'destroy')

		const response = await postNodeRequest(adapter, env)

		expect(response.status).toBe(413)
		expect(env.outgoing.setHeader).not.toHaveBeenCalled()
		expect(destroy).not.toHaveBeenCalled()
		env.outgoing.emit('finish')
		expect(destroy).toHaveBeenCalledOnce()
	})

	test('lets a dynamic CORS delegate read request metadata without creating the unread copy', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		let seen: unknown
		adapter.enableCors((req, callback) => {
			const request = req as unknown as Context['req']
			seen = {
				method: request.method,
				origin: request.header('origin'),
				pending:
					getState({ req: request } as Context).pendingRawRequest !== undefined,
				url: request.url,
			}
			callback(null, { origin: true })
		})
		let downstream: unknown
		adapter.hono.use('/echo', async (ctx, next) => {
			downstream = {
				header: Object.getOwnPropertyDescriptor(ctx.req, 'header'),
				method: Object.getOwnPropertyDescriptor(ctx.req, 'method'),
				pending: getState(ctx).pendingRawRequest !== undefined,
				url: Object.getOwnPropertyDescriptor(ctx.req, 'url'),
			}
			await next()
		})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})

		const response = await adapter.hono.request('/echo?a=1', {
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(encoder.encode('{"a":1}'))
					controller.close()
				},
			}),
			duplex: 'half',
			headers: {
				'content-type': 'application/json',
				origin: 'https://app.test',
			},
			method: 'POST',
		} as RequestInit & { duplex: 'half' })

		expect(response.headers.get('access-control-allow-origin')).toBe(
			'https://app.test'
		)
		await expect(response.json()).resolves.toEqual({ body: { a: 1 } })
		expect(seen).toEqual({
			method: 'POST',
			origin: 'https://app.test',
			pending: true,
			url: 'http://localhost/echo?a=1',
		})
		expect(downstream).toEqual({
			header: undefined,
			method: undefined,
			pending: true,
			url: undefined,
		})
	})

	test('reads Origin and Host edited in place on the Fetch headers of a @hono/node-server request', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		adapter.hono.use('/echo', async (ctx, next) => {
			ctx.req.raw.headers.set('origin', 'https://edited.test')
			ctx.req.raw.headers.set('host', 'edited.test')
			await next()
		})
		const origins: (string | undefined)[] = []
		adapter.enableCors({
			origin: (origin, callback) => {
				origins.push(origin)
				callback(null, origin === 'https://edited.test')
			},
		})
		let hostname: string | undefined
		adapter.get('/echo', (req, ctx) => {
			hostname = adapter.getRequestHostname(req as never)
			adapter.reply(ctx, {})
		})
		const env = createChunkedNodeEnv([], 1, undefined, {
			origin: 'https://app.test',
		})
		Object.assign(env.incoming, { method: 'GET' })

		const response = await postNodeRequest(adapter, env)

		expect(origins).toEqual(['https://edited.test'])
		expect(response.headers.get('access-control-allow-origin')).toBe(
			'https://edited.test'
		)
		expect(hostname).toBe('edited.test')
	})

	test('replays a buffered body whose unread copy middleware locked before deferred parsing', async () => {
		const adapter = new HonoAdapter()
		let locked: boolean | undefined
		// Registered before initHttpServer(), so the default parsers run after it.
		adapter.hono.use('/echo', async (ctx, next) => {
			ctx.req.raw.body?.getReader()
			locked = ctx.req.raw.body?.locked
			await next()
		})
		adapter.initHttpServer({})
		adapter.post('/echo', async (req, ctx) => {
			adapter.reply(ctx, {
				body: getNestHonoRequest(req).body,
				replay: await ctx.req.raw.text(),
			})
		})

		const response = await postChunks(adapter, '/echo', [
			encoder.encode('{"a":'),
			encoder.encode('3}'),
		])

		expect(locked).toBe(true)
		await expect(response.json()).resolves.toEqual({
			body: { a: 3 },
			replay: '{"a":3}',
		})
	})
	test('rejects a Node.js HTTP/1.x body over the limit by the Content-Length it was framed by, not one edited on its Fetch headers', async () => {
		const adapter = createLimitedAdapter(4)
		adapter.addSecurityHook(request => {
			request.raw.headers.set('content-length', '1')
			return
		})
		const body = `{"a":"${'x'.repeat(992)}"}`
		const env = createChunkedNodeEnv([body], 1, undefined, {
			'content-length': String(body.length),
		})

		const response = await postNodeRequest(adapter, env)

		expect(body).toHaveLength(1000)
		expect(response.status).toBe(413)
	})

	test('keeps the headers middleware edited on a created copy while its replacement is pending', async () => {
		const adapter = new HonoAdapter()
		// Registered before initHttpServer(), so the default parsers run after it.
		adapter.hono.use('/echo', async (ctx, next) => {
			ctx.req.raw.headers.set('host', 'edited.test')
			ctx.req.raw.body?.getReader()
			await next()
		})
		adapter.initHttpServer({})
		adapter.post('/echo', async (req, ctx) => {
			const state = getState(ctx)
			const before = {
				hostname: adapter.getRequestHostname(req as never),
				pending: state.pendingRawRequest !== undefined,
			}
			const replay = await ctx.req.raw.text()
			adapter.reply(ctx, {
				after: adapter.getRequestHostname(req as never),
				before,
				body: getNestHonoRequest(req).body,
				replay,
			})
		})

		const response = await postChunks(adapter, '/echo', [
			encoder.encode('{"a":'),
			encoder.encode('4}'),
		])

		await expect(response.json()).resolves.toEqual({
			after: 'edited.test',
			before: { hostname: 'edited.test', pending: true },
			body: { a: 4 },
			replay: '{"a":4}',
		})
	})

	test('leaves a request with non-configurable metadata unguarded for a dynamic CORS delegate', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		adapter.hono.use('/echo', async (ctx, next) => {
			Object.defineProperty(ctx.req, 'method', {
				configurable: false,
				value: 'POST',
			})
			await next()
		})
		let seen: unknown
		adapter.enableCors((req, callback) => {
			const request = req as unknown as Context['req']
			seen = { method: request.method, origin: request.header('origin') }
			callback(null, { origin: true })
		})
		let downstream: unknown
		adapter.hono.use('/echo', async (ctx, next) => {
			downstream = {
				header: Object.getOwnPropertyDescriptor(ctx.req, 'header'),
				url: Object.getOwnPropertyDescriptor(ctx.req, 'url'),
			}
			await next()
		})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})

		const response = await adapter.hono.request('/echo', {
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(encoder.encode('{"a":5}'))
					controller.close()
				},
			}),
			duplex: 'half',
			headers: {
				'content-type': 'application/json',
				origin: 'https://app.test',
			},
			method: 'POST',
		} as RequestInit & { duplex: 'half' })

		expect(response.status).toBe(200)
		expect(response.headers.get('access-control-allow-origin')).toBe(
			'https://app.test'
		)
		await expect(response.json()).resolves.toEqual({ body: { a: 5 } })
		expect(seen).toEqual({ method: 'POST', origin: 'https://app.test' })
		expect(downstream).toEqual({ header: undefined, url: undefined })
	})

	test('reads a header() wrapper earlier middleware defined in a dynamic CORS delegate and origin callback', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		let wrapper: unknown
		adapter.hono.use('/echo', async (ctx, next) => {
			const header = ctx.req.header.bind(ctx.req)
			wrapper = (name?: string) =>
				name?.toLowerCase() === 'origin' ? 'https://wrapped.test' : header(name)
			Object.defineProperty(ctx.req, 'header', {
				configurable: true,
				value: wrapper,
				writable: true,
			})
			await next()
		})
		let seen: unknown
		const origins: (string | undefined)[] = []
		adapter.enableCors((req, callback) => {
			const request = req as unknown as Context['req']
			seen = { method: request.method, origin: request.header('origin') }
			callback(null, {
				origin: (origin, done) => {
					origins.push(origin)
					done(null, origin === 'https://wrapped.test')
				},
			})
		})
		let downstream: unknown
		adapter.hono.use('/echo', async (ctx, next) => {
			downstream = {
				header: ctx.req.header === wrapper,
				method: Object.getOwnPropertyDescriptor(ctx.req, 'method'),
				url: Object.getOwnPropertyDescriptor(ctx.req, 'url'),
			}
			await next()
		})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})

		const response = await adapter.hono.request('/echo', {
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(encoder.encode('{"a":6}'))
					controller.close()
				},
			}),
			duplex: 'half',
			headers: {
				'content-type': 'application/json',
				origin: 'https://app.test',
			},
			method: 'POST',
		} as RequestInit & { duplex: 'half' })

		expect(response.headers.get('access-control-allow-origin')).toBe(
			'https://wrapped.test'
		)
		await expect(response.json()).resolves.toEqual({ body: { a: 6 } })
		expect(seen).toEqual({ method: 'POST', origin: 'https://wrapped.test' })
		expect(origins).toEqual(['https://wrapped.test'])
		expect(downstream).toEqual({
			header: true,
			method: undefined,
			url: undefined,
		})
	})
})

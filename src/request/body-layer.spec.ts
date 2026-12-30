import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import {
	HttpException,
	Logger,
	type NestApplicationOptions,
	RequestMethod,
} from '@nestjs/common'
import { type Context, Hono } from 'hono'
import { createNodeServerRequest } from '../../tests/fixtures/node-server-request'
import type { Nest12ApplicationOptions } from '../helpers/nest-12'
import { getNestHonoRequest } from '../helpers/request'
import { HonoAdapter } from '../hono-adapter'
import type { HonoAdapterOptions } from '../options'
import { hasFetchHeaders } from '../server/node-internals'
import { ParserRegistry } from './parser-registry'

interface CapturedBody {
	body?: unknown
	rawBody?: string
}

beforeEach(() => {
	vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
	vi.restoreAllMocks()
})

/**
 * An adapter whose `/echo` route answers the parsed body, and whose error
 * handler answers `HttpException`s with their status and message.
 */
function createEchoAdapter(
	options?: HonoAdapterOptions,
	setup?: (adapter: HonoAdapter) => void
) {
	const adapter = new HonoAdapter(options)
	setup?.(adapter)
	adapter.setErrorHandler((error, _req, ctx) => {
		const status = error instanceof HttpException ? error.getStatus() : 500
		adapter.status(ctx, status)
		adapter.reply(ctx, { message: error.message, statusCode: status })
	})
	adapter.post('/echo', (req, ctx) => {
		const nestReq = getNestHonoRequest(req)
		const captured: CapturedBody = {
			body: nestReq.body,
			rawBody: nestReq.rawBody?.toString('utf8'),
		}
		adapter.reply(ctx, captured)
	})
	return adapter
}

function postText(
	adapter: HonoAdapter,
	body: string,
	contentType = 'text/plain',
	env?: object
) {
	return adapter.hono.request(
		'/echo',
		{ body, headers: { 'content-type': contentType }, method: 'POST' },
		env
	)
}

/** `ctx.env` as an `@hono/node-server` request over HTTP/2 or HTTP/1.x has it. */
function createNodeEnv(
	headers: Record<string, string>,
	httpVersionMajor: number,
	rawHeaders?: string[]
) {
	return {
		incoming: Object.assign(new EventEmitter(), {
			destroy: vi.fn(),
			headers,
			pause: vi.fn(),
			resume: vi.fn(),
			httpVersionMajor,
			rawHeaders,
		}),
		outgoing: Object.assign(new EventEmitter(), { setHeader: vi.fn() }),
	}
}

interface NodeRequestOptions {
	body?: string
	headers: Record<string, string>
	method?: string
	path?: string
	/** `incoming.rawBody`, as a wrapper that read the body itself sets it. */
	rawBody?: Buffer
	rawHeaders?: string[]
}

/** Sends the HTTP/1.x request `@hono/node-server` creates for `headers`. */
function sendNodeRequest(
	adapter: HonoAdapter,
	{
		body,
		headers,
		method = 'POST',
		path = '/echo',
		rawBody,
		rawHeaders = Object.entries(headers).flat(),
	}: NodeRequestOptions
) {
	const chunks = body === undefined ? [] : [Buffer.from(body)]
	const incoming = Object.assign(Readable.from(chunks), {
		headers: { host: 'localhost', ...headers },
		httpVersionMajor: 1,
		method,
		rawHeaders: ['Host', 'localhost', ...rawHeaders],
		url: path,
		...(rawBody && { rawBody }),
	})
	const outgoing = Object.assign(new EventEmitter(), { setHeader: vi.fn() })
	return adapter.hono.request(createNodeServerRequest(incoming), undefined, {
		incoming,
		outgoing,
	})
}

describe('body layer', () => {
	test('enforces the body limit on a standalone adapter without initHttpServer', async () => {
		const adapter = createEchoAdapter({ bodyLimit: 4 })

		expect((await postText(adapter, 'x'.repeat(100))).status).toBe(413)
		const small = await postText(adapter, 'xx')
		expect(small.status).toBe(200)
		await expect(small.json()).resolves.toEqual({})
	})

	test('applies a useBodyParser() limit registered before initHttpServer', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.useBodyParser('json', false, { limit: '16b' })
		})
		adapter.initHttpServer({})

		const large = await postText(
			adapter,
			JSON.stringify({ text: 'x'.repeat(100) }),
			'application/json'
		)
		expect(large.status).toBe(413)
		const small = await postText(adapter, '{"ok":true}', 'application/json')
		await expect(small.json()).resolves.toEqual({ body: { ok: true } })
	})

	test('rejects oversized malformed JSON with 413 under a late parser limit', async () => {
		const adapter = createEchoAdapter()
		adapter.initHttpServer({})
		adapter.useBodyParser('json', false, { limit: '10b' })

		const response = await postText(
			adapter,
			`{${'x'.repeat(100)}`,
			'application/json'
		)

		expect(response.status).toBe(413)
	})

	test('merges parser aliases, keeping the latest explicit limit and rawBody', async () => {
		const adapter = createEchoAdapter()
		const useBodyParserSpy = vi.spyOn(adapter, 'useBodyParser')
		adapter.useBodyParser('application/json', true, { limit: 8 })
		adapter.useBodyParser('json', false, { limit: '1kb' })
		adapter.useBodyParser('JSON', false)
		adapter.initHttpServer({})

		expect(useBodyParserSpy.mock.calls.map(([type]) => type)).toEqual([
			'application/json',
			'json',
			'JSON',
			'urlencoded',
			'text',
			'multipart/form-data',
		])
		const response = await postText(
			adapter,
			JSON.stringify({ text: 'x'.repeat(100) }),
			'application/json'
		)
		expect(response.status).toBe(200)
		await expect(response.json()).resolves.toEqual({
			body: { text: 'x'.repeat(100) },
			rawBody: JSON.stringify({ text: 'x'.repeat(100) }),
		})
	})

	test.each([
		['text/plain', 'text', 'text/html'],
		['application/x-www-form-urlencoded', 'urlencoded', undefined],
		['application/octet-stream', 'raw', undefined],
	])('registers %s as the %s parser', async (alias, _type, sibling) => {
		const adapter = createEchoAdapter()
		adapter.useBodyParser(alias, false, { limit: 4 })
		adapter.initHttpServer({})

		expect((await postText(adapter, 'x'.repeat(10), alias)).status, alias).toBe(
			413
		)
		if (sibling)
			expect((await postText(adapter, 'x'.repeat(10), sibling)).status).toBe(
				413
			)
	})

	test('never raises the adapter bodyLimit with a parser limit', async () => {
		const adapter = createEchoAdapter({ bodyLimit: 4 })
		adapter.useBodyParser('text', false, { limit: '1kb' })

		const response = await postText(adapter, 'x'.repeat(10))

		expect(response.status).toBe(413)
		await expect(response.json()).resolves.toMatchObject({
			message: 'Payload too large',
		})
	})

	test('applies parser limits on skipBodyParserFor routes without parsing', async () => {
		const adapter = createEchoAdapter({ skipBodyParserFor: ['/echo'] })
		adapter.useBodyParser('text', false, { limit: 4 })
		adapter.initHttpServer({})

		expect((await postText(adapter, 'x'.repeat(10))).status).toBe(413)
		await expect((await postText(adapter, 'xx')).json()).resolves.toEqual({})
	})

	test('keeps defaults off with bodyParser: false, but applies explicit parsers', async () => {
		const adapter = createEchoAdapter()
		adapter.initHttpServer({ bodyParser: false })

		expect(adapter.isParserRegistered).toBe(false)
		await expect(
			(await postText(adapter, '{"a":1}', 'application/json')).json()
		).resolves.toEqual({})

		adapter.useBodyParser('json', false)
		expect(adapter.isParserRegistered).toBe(true)
		await expect(
			(await postText(adapter, '{"a":1}', 'application/json')).json()
		).resolves.toEqual({ body: { a: 1 } })
		await expect((await postText(adapter, 'text')).json()).resolves.toEqual({})
	})

	test('enforces the body limit for a Hono app mounted before initHttpServer', async () => {
		const subApp = new Hono()
		subApp.post('/', async ctx => ctx.text(await ctx.req.text()))
		const adapter = createEchoAdapter({ bodyLimit: 8 }, a => {
			a.hono.route('/sub', subApp)
		})
		adapter.initHttpServer({})

		const response = await adapter.hono.request('/sub', {
			body: 'x'.repeat(100),
			method: 'POST',
		})

		expect(response.status).toBe(413)
	})

	test('parses the body of a request middleware replaced after parsing', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.hono.use('/echo', async (ctx, next) => {
				const original = ctx.req.raw
				ctx.req.raw = new Request(original.url, {
					body: '{"replaced":true}',
					headers: original.headers,
					method: original.method,
				})
				await next()
			})
		})
		adapter.initHttpServer({ rawBody: true })

		const response = await postText(
			adapter,
			'{"original":true}',
			'application/json'
		)

		await expect(response.json()).resolves.toEqual({
			body: { replaced: true },
			rawBody: '{"replaced":true}',
		})
	})

	test.each([
		'json',
		'text',
		'arrayBuffer',
	] as const)('drops the body ctx.req.%s() cached before middleware replaced the request', async method => {
		const adapter = new HonoAdapter()
		adapter.hono.use('/echo', async (ctx, next) => {
			await ctx.req[method]()
			ctx.req.raw = new Request(ctx.req.raw.url, {
				body: '{"replaced":true}',
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			await next()
		})
		adapter.initHttpServer({})
		adapter.post('/echo', async (req, ctx) => {
			await adapter.reply(ctx, {
				body: getNestHonoRequest(req).body,
				raw: await ctx.req.raw.clone().json(),
				hono: await ctx.req.json(),
			})
		})

		const response = await postText(
			adapter,
			'{"original":true}',
			'application/json'
		)

		await expect(response.json()).resolves.toEqual({
			body: { replaced: true },
			hono: { replaced: true },
			raw: { replaced: true },
		})
	})

	test('keeps the body Hono cached from the replacement itself', async () => {
		const adapter = new HonoAdapter({
			bodyLimit: false,
			skipBodyParserFor: ['/echo'],
		})
		adapter.initHttpServer({})
		adapter.hono.use('/echo', async (ctx, next) => {
			ctx.req.raw = new Request(ctx.req.raw.url, {
				body: '{"replaced":true}',
				headers: { 'content-type': 'application/json' },
				method: 'POST',
			})
			await ctx.req.json()
			await next()
		})
		adapter.post('/echo', async (_req, ctx) => {
			await adapter.reply(ctx, await ctx.req.json())
		})

		const response = await postText(
			adapter,
			'{"original":true}',
			'application/json'
		)

		await expect(response.json()).resolves.toEqual({ replaced: true })
	})

	test('keeps the parsed body when middleware only reads the adapter copy', async () => {
		const parsedBodies: unknown[] = []
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		adapter.hono.use('/echo', async (ctx, next) => {
			parsedBodies.push(getNestHonoRequest(ctx.req).body)
			await ctx.req.raw.text()
			await next()
		})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})

		const response = await postText(adapter, '{"ok":true}', 'application/json')

		await expect(response.json()).resolves.toEqual({ body: { ok: true } })
		expect(parsedBodies).toEqual([{ ok: true }])
	})

	test('keeps a body middleware set itself on a replaced request', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.hono.use('/echo', async (ctx, next) => {
				const original = ctx.req.raw
				ctx.req.raw = new Request(original.url, {
					body: '{"replaced":true}',
					headers: original.headers,
					method: original.method,
				})
				getNestHonoRequest(ctx.req).body = { custom: true }
				await next()
			})
		})
		adapter.initHttpServer({})

		const response = await postText(adapter, '{}', 'application/json')

		await expect(response.json()).resolves.toEqual({ body: { custom: true } })
	})

	test('enforces route request size limits for a request Nest middleware sees replaced', async () => {
		const adapter = new HonoAdapter({
			requestSizeLimits: [{ maxBytes: 3, path: '/small' }],
		})
		adapter.hono.use(async (ctx, next) => {
			const original = ctx.req.raw
			ctx.req.raw = new Request(original.url.replace('/upload', '/small'), {
				body: await original.arrayBuffer(),
				headers: original.headers,
				method: original.method,
			})
			await next()
		})
		adapter.initHttpServer({})
		adapter.setErrorHandler((error, _req, ctx) => {
			adapter.status(ctx, (error as HttpException).getStatus?.() ?? 500)
			adapter.reply(ctx, { message: error.message })
		})
		const middlewareRan = vi.fn()
		const factory = await adapter.createMiddlewareFactory(RequestMethod.ALL)
		factory('/upload', (_req: unknown, _res: unknown, next: () => void) => {
			middlewareRan()
			next()
		})
		adapter.post('/upload', (_req, ctx) => {
			adapter.reply(ctx, 'accepted')
		})

		const response = await adapter.hono.request('/upload', {
			body: '123456',
			headers: { 'content-type': 'application/octet-stream' },
			method: 'POST',
		})

		expect(response.status).toBe(413)
		expect(middlewareRan).not.toHaveBeenCalled()
	})

	test.each([
		['a comma-joined Content-Type', 'application/json, text/plain', 400],
		['a quoted comma', 'application/json; profile="a,b"', 200],
		['an escaped quote', 'application/json; profile="a\\"b,c"', 200],
		['a quoted comma in text', 'text/plain; profile="a,b"', 200],
		['an unterminated quote', 'text/plain; profile="unterminated', 200],
		[
			'a closed quoted comma before an unterminated quote',
			'text/plain; a="b,c"; profile="unterminated',
			200,
		],
		[
			'a type joined to an unterminated quote',
			'text/plain; profile="unterminated, application/json',
			400,
		],
		[
			'a type joined to an unterminated quote ending in a backslash',
			'text/plain; profile="unterminated\\, application/json',
			400,
		],
		[
			'a joined type whose own quote closes the open one',
			'text/plain; profile="open, multipart/form-data; boundary="abc"',
			400,
		],
		[
			'a joined type between two quotes that close each other',
			'application/json; a=", text/plain; b="',
			400,
		],
		[
			'a joined type without parameters before the closing quote',
			'application/json; a=", text/plain"',
			400,
		],
		[
			'a closing quote that does not end the parameter',
			'text/plain; a="b, c"d',
			400,
		],
		[
			'a quoted comma before another parameter',
			'text/plain; a="b, c" ; d=e',
			200,
		],
		[
			'quoted URLs',
			'application/ld+json; profile="http://a.test/b, http://a.test/c"',
			200,
		],
	])('answers %s (%s) with %i', async (_label, contentType, status) => {
		const adapter = createEchoAdapter()
		adapter.initHttpServer({})

		const response = await postText(adapter, '{"ok":true}', contentType)

		expect(response.status).toBe(status)
	})

	test('rejects a second Content-Type in Node rawHeaders', async () => {
		const adapter = createEchoAdapter()
		adapter.initHttpServer({})
		const headers = {
			'content-length': '2',
			'content-type': 'application/json',
		}

		const duplicate = await sendNodeRequest(adapter, {
			body: '{}',
			headers,
			rawHeaders: [
				'Content-Type',
				'application/json',
				'CONTENT-TYPE',
				'text/plain',
			],
		})
		const single = await sendNodeRequest(adapter, { body: '{}', headers })

		expect(duplicate.status).toBe(400)
		await expect(duplicate.json()).resolves.toMatchObject({
			message: 'Duplicate Content-Type header',
		})
		expect(single.status).toBe(200)
	})

	test.each([
		['no', {}],
		['a zero', { 'content-length': '0' }],
		['a shorter', { 'content-length': '2' }],
	])('counts incoming.rawBody behind %s Content-Length', async (_label, framing) => {
		const adapter = createEchoAdapter({ bodyLimit: 4 })
		adapter.initHttpServer({})
		const headers = { 'content-type': 'text/plain', ...framing }

		const large = await sendNodeRequest(adapter, {
			headers,
			rawBody: Buffer.from('12345678901234'),
		})
		const small = await sendNodeRequest(adapter, {
			headers,
			rawBody: Buffer.from('1234'),
		})

		expect(large.status).toBe(413)
		expect(small.status).toBe(200)
		await expect(small.json()).resolves.toEqual({ body: '1234' })
	})

	test('limits incoming.rawBody by its own length behind an overstated Content-Length', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.useBodyParser('text', false, { limit: 4 })
		})
		adapter.initHttpServer({})
		const headers = { 'content-length': '8', 'content-type': 'text/plain' }

		const small = await sendNodeRequest(adapter, {
			headers,
			rawBody: Buffer.from('123'),
		})
		const large = await sendNodeRequest(adapter, {
			headers,
			rawBody: Buffer.from('12345678901234'),
		})

		expect(small.status).toBe(200)
		await expect(small.json()).resolves.toEqual({ body: '123' })
		expect(large.status).toBe(413)
	})

	test('reads the Content-Type of a native Request passed with unrelated Node bindings', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.useBodyParser('json', false, { limit: 4 })
		})
		adapter.initHttpServer({})
		const env = createNodeEnv(
			{ 'content-length': '2', 'content-type': 'text/plain' },
			1,
			['Content-Type', 'text/plain', 'Content-Type', 'text/html']
		)

		const large = await postText(adapter, '{"a":123}', 'application/json', env)
		const small = await postText(adapter, '{}', 'application/json', env)

		expect(large.status).toBe(413)
		// The second Content-Type of the bindings is not this request's.
		expect(small.status).toBe(200)
		await expect(small.json()).resolves.toEqual({ body: {} })
	})

	test('creates no Fetch Headers for deferred parsing when middleware read none', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.hono.use('*', (_ctx, next) => next())
		})
		let created: boolean | undefined
		adapter.initHttpServer({})
		adapter.hono.use('/upload', async (ctx, next) => {
			created = hasFetchHeaders(ctx.req.raw)
			await next()
		})
		adapter.post('/upload', (_req, ctx) => {
			adapter.reply(ctx, 'ok')
		})

		const response = await sendNodeRequest(adapter, {
			body: 'x',
			headers: { 'content-length': '1', 'content-type': 'image/png' },
			path: '/upload',
		})

		expect(response.status).toBe(200)
		expect(created).toBe(false)
	})

	test('counts an HTTP/2 body without Content-Length against bodyLimit', async () => {
		const adapter = createEchoAdapter({ bodyLimit: 4 })
		adapter.initHttpServer({})

		const response = await postText(
			adapter,
			'x'.repeat(100),
			'text/plain',
			createNodeEnv({ 'content-type': 'text/plain' }, 2)
		)

		expect(response.status).toBe(413)
	})

	test('enforces multipartLimits on an HTTP/2 body without Content-Length', async () => {
		const adapter = createEchoAdapter({
			multipartLimits: { files: 0 },
			skipBodyParserFor: ['/echo'],
		})
		adapter.initHttpServer({})
		const contentType = 'multipart/form-data; boundary=b'

		const response = await postText(
			adapter,
			'--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nx\r\n--b--\r\n',
			contentType,
			createNodeEnv({ 'content-type': contentType }, 2)
		)

		expect(response.status).toBe(400)
	})

	test.each([
		'10abc',
		'1abc',
		'-1',
		'1, 999999',
	])('counts an HTTP/1.1 body with Content-Length %j', async contentLength => {
		const adapter = createEchoAdapter({ bodyLimit: 4 })
		adapter.initHttpServer({})

		const response = await postText(
			adapter,
			'x'.repeat(100),
			'text/plain',
			createNodeEnv(
				{ 'content-length': contentLength, 'content-type': 'text/plain' },
				1
			)
		)

		expect(response.status).toBe(413)
	})

	test('rejects a declared Content-Length above Number.MAX_SAFE_INTEGER', async () => {
		const adapter = createEchoAdapter({
			bodyLimit: Number.MAX_SAFE_INTEGER,
		})
		adapter.initHttpServer({})
		const headers = {
			'content-length': '9007199254740993',
			'content-type': 'text/plain',
		}

		const response = await adapter.hono.request('/echo', {
			body: 'x',
			headers,
			method: 'POST',
		})

		expect(response.status).toBe(413)
	})

	test('keeps req.body = {} for HEAD JSON requests without a body', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		let captured: unknown
		adapter.head('/head', (req, ctx: Context) => {
			captured = getNestHonoRequest(req).body
			adapter.reply(ctx, undefined, 204)
		})

		await adapter.hono.request('/head', {
			headers: { 'content-type': 'application/json' },
			method: 'HEAD',
		})

		expect(captured).toEqual({})
	})

	test('keeps a common adapter at its two layers, so parsing stays in the body layer', () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})

		expect(adapter.hono.routes).toHaveLength(2)
	})

	test.each([
		['malformed JSON', '{bad', 'application/json'],
		['a wrong Content-Type', '{"fixed":true}', 'text/x-json'],
	])('lets middleware registered before initHttpServer repair %s before default parsing', async (_label, body, contentType) => {
		const adapter = createEchoAdapter({}, a => {
			a.hono.use('/echo', async (ctx, next) => {
				const original = ctx.req.raw
				ctx.req.raw = new Request(original.url, {
					body: '{"fixed":true}',
					headers: { 'content-type': 'application/json' },
					method: original.method,
				})
				await next()
			})
		})
		adapter.initHttpServer({})

		const response = await postText(adapter, body, contentType)

		expect(response.status).toBe(200)
		await expect(response.json()).resolves.toEqual({ body: { fixed: true } })
	})

	test('still enforces body limits ahead of middleware registered before initHttpServer', async () => {
		const middleware = vi.fn((_ctx: Context, next: () => Promise<void>) =>
			next()
		)
		const adapter = createEchoAdapter({ bodyLimit: 4 }, a => {
			a.hono.use('/echo', middleware)
		})
		adapter.initHttpServer({})

		expect((await postText(adapter, 'x'.repeat(100))).status).toBe(413)
		expect(middleware).not.toHaveBeenCalled()
	})

	test('answers 503 for an early-mounted Hono app during shutdown, and limits it before', async () => {
		const subApp = new Hono()
		subApp.post('/', async ctx => ctx.text(await ctx.req.text()))
		const adapter = createEchoAdapter({ bodyLimit: 4 }, a => {
			a.hono.route('/sub', subApp)
		})
		adapter.initHttpServer({
			return503OnClosing: true,
		} as Nest12ApplicationOptions & NestApplicationOptions)
		const post = () =>
			adapter.hono.request('/sub', { body: 'x'.repeat(100), method: 'POST' })

		expect((await post()).status).toBe(413)
		adapter.prepareClose()
		const response = await post()

		expect(response.status).toBe(503)
		expect(response.headers.get('connection')).toBe('close')
	})

	test('applies an app-wide rawBody to an early explicit parser and its vendor types', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.useBodyParser('application/json', false)
		})
		const useBodyParserSpy = vi.spyOn(adapter, 'useBodyParser')
		adapter.initHttpServer({ rawBody: true })

		const response = await postText(
			adapter,
			'{"ok":true}',
			'application/vnd.api+json'
		)

		expect(useBodyParserSpy.mock.calls.map(([type]) => type)).toEqual([
			'urlencoded',
			'text',
			'multipart/form-data',
		])
		await expect(response.json()).resolves.toEqual({
			body: { ok: true },
			rawBody: '{"ok":true}',
		})
	})

	test.each([
		['application/vnd.api+json', '{"ok":true}', { ok: true }],
		['text/csv', 'a,b', 'a,b'],
		['application/octet-stream', 'bytes', undefined],
	])('applies an app-wide rawBody to an early explicit %s parser', async (type, text, parsed) => {
		const adapter = createEchoAdapter({}, a => {
			a.useBodyParser(type, false)
		})
		adapter.initHttpServer({ rawBody: true })

		const captured = await (await postText(adapter, text, type)).json()

		expect(captured).toMatchObject({ rawBody: text })
		if (parsed !== undefined) expect(captured).toMatchObject({ body: parsed })
	})

	test('applies an app-wide rawBody to a parser registered after initHttpServer', async () => {
		const adapter = createEchoAdapter()
		adapter.initHttpServer({ rawBody: true })
		adapter.useBodyParser('application/octet-stream', false)

		const response = await postText(
			adapter,
			'bytes',
			'application/octet-stream'
		)

		await expect(response.json()).resolves.toMatchObject({ rawBody: 'bytes' })
	})

	test.each([
		'before',
		'after',
	])('applies an app-wide rawBody with bodyParser: false to a parser registered %s initHttpServer', async order => {
		const adapter = createEchoAdapter()
		const register = () => adapter.useBodyParser('text/csv', false)
		if (order === 'before') register()
		adapter.initHttpServer({ bodyParser: false, rawBody: true })
		if (order === 'after') register()

		const csv = await postText(adapter, 'a,b', 'text/csv')
		const json = await postText(adapter, '{"a":1}', 'application/json')

		await expect(csv.json()).resolves.toEqual({ body: 'a,b', rawBody: 'a,b' })
		await expect(json.json()).resolves.toEqual({})
	})

	test.each([
		'0',
		'2',
	])('counts a native Request passed with HTTP/1.x bindings declaring Content-Length: %s', async contentLength => {
		const adapter = createEchoAdapter({ bodyLimit: 4 })
		adapter.initHttpServer({})

		const response = await postText(
			adapter,
			'x'.repeat(14),
			'text/plain',
			createNodeEnv(
				{ 'content-length': contentLength, 'content-type': 'text/plain' },
				1
			)
		)

		expect(response.status).toBe(413)
	})

	test('parses the restored request when middleware swaps ctx.req.raw and restores it', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		const originals = new WeakMap<Context, Request>()
		const middlewareBodies: unknown[] = []
		adapter.hono.use('/echo', async (ctx, next) => {
			const original = ctx.req.raw
			originals.set(ctx, original)
			ctx.req.raw = new Request(original.url, {
				body: '{"second":true}',
				headers: original.headers,
				method: original.method,
			})
			await next()
		})
		const factory = await adapter.createMiddlewareFactory(RequestMethod.ALL)
		factory('/echo', (req: Context['req'], _res: unknown, next: () => void) => {
			middlewareBodies.push(getNestHonoRequest(req).body)
			next()
		})
		adapter.hono.use('/echo', async (ctx, next) => {
			ctx.req.raw = originals.get(ctx) as Request
			await next()
		})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})

		const response = await postText(
			adapter,
			'{"first":true}',
			'application/json'
		)

		expect(middlewareBodies).toEqual([{ second: true }])
		await expect(response.json()).resolves.toEqual({ body: { first: true } })
	})

	test.each([
		'GET',
		'HEAD',
	])('counts HTTP/2 %s stream data that the Fetch request does not expose', async method => {
		const adapter = new HonoAdapter({ bodyLimit: 4 })
		adapter.initHttpServer({})
		adapter.setErrorHandler((error, _req, ctx) => {
			adapter.status(
				ctx,
				error instanceof HttpException ? error.getStatus() : 500
			)
			adapter.reply(ctx, { message: error.message })
		})
		adapter.get('/h2', (_req, ctx) => {
			adapter.reply(ctx, 'ok')
		})
		const send = (data: string) => {
			const incoming = Object.assign(Readable.from([Buffer.from(data)]), {
				headers: { host: 'localhost' },
				httpVersionMajor: 2,
				method,
				rawHeaders: [],
				url: '/h2',
			})
			return adapter.hono.request(
				createNodeServerRequest(incoming),
				undefined,
				{
					incoming,
					outgoing: new EventEmitter(),
				}
			)
		}

		const large = await send('x'.repeat(100))
		const small = await send('xx')

		expect(large.status).toBe(413)
		expect(small.status).toBe(200)
	})

	test('counts an HTTP/2 body longer than its declared Content-Length', async () => {
		const adapter = createEchoAdapter({ bodyLimit: 4 })
		adapter.initHttpServer({})

		const response = await postText(
			adapter,
			'x'.repeat(100),
			'text/plain',
			createNodeEnv({ 'content-length': '2', 'content-type': 'text/plain' }, 2)
		)

		expect(response.status).toBe(413)
	})

	test('checks a duplicate Content-Type only when a body may exist or a parser runs', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({})
		adapter.setErrorHandler((error, _req, ctx) => {
			adapter.status(
				ctx,
				error instanceof HttpException ? error.getStatus() : 500
			)
			adapter.reply(ctx, { message: error.message })
		})
		adapter.delete('/item', (_req, ctx) => {
			adapter.reply(ctx, 'deleted')
		})
		adapter.head('/item', (_req, ctx) => {
			adapter.reply(ctx, undefined, 204)
		})

		const bodyless = await adapter.hono.request('/item', {
			headers: { 'content-type': 'application/x-custom, text/x-other' },
			method: 'DELETE',
		})
		const headJson = await sendNodeRequest(adapter, {
			headers: { 'content-type': 'application/json' },
			method: 'HEAD',
			path: '/item',
			rawHeaders: [
				'Content-Type',
				'application/json',
				'Content-Type',
				'text/plain',
			],
		})

		expect(bodyless.status).toBe(200)
		expect(headJson.status).toBe(400)
	})

	test('keeps default parsing deferred for a pre-init Nest middleware after a request replacement', async () => {
		const middlewareBodies: unknown[] = []
		const adapter = new HonoAdapter()
		adapter.hono.use('/echo', async (ctx, next) => {
			const original = ctx.req.raw
			ctx.req.raw = new Request(original.url, {
				body: '{"replaced":true}',
				headers: { 'content-type': 'text/plain' },
				method: original.method,
			})
			await next()
		})
		const factory = await adapter.createMiddlewareFactory(RequestMethod.ALL)
		factory('/echo', (req: Context['req'], _res: unknown, next: () => void) => {
			middlewareBodies.push(getNestHonoRequest(req).body)
			req.raw.headers.set('content-type', 'application/json')
			next()
		})
		adapter.initHttpServer({})
		adapter.post('/echo', (req, ctx) => {
			adapter.reply(ctx, { body: getNestHonoRequest(req).body })
		})

		const response = await postText(adapter, '{}', 'application/json')

		expect(middlewareBodies).toEqual([undefined])
		await expect(response.json()).resolves.toEqual({
			body: { replaced: true },
		})
	})

	test('reads a Content-Type middleware rewrote in place before deferred parsing', async () => {
		const adapter = createEchoAdapter({ bodyLimit: false }, a => {
			a.hono.use('/echo', async (ctx, next) => {
				ctx.req.raw.headers.set('content-type', 'application/json')
				await next()
			})
		})
		adapter.initHttpServer({})

		const response = await postText(adapter, '{"json":true}', 'text/plain')

		await expect(response.json()).resolves.toEqual({ body: { json: true } })
	})

	test.each([
		['application/json', '{"text":"longer than 10"}', 413],
		['application/json', '{"a":1}', 200],
		[
			'multipart/form-data; boundary=b',
			'--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nx\r\n--b--\r\n',
			400,
		],
	])('enforces the limits of a Content-Type rewritten to %s before deferred parsing', async (contentType, body, status) => {
		const adapter = createEchoAdapter({ multipartLimits: { files: 0 } }, a => {
			a.hono.use('*', async (ctx, next) => {
				ctx.req.raw.headers.set('content-type', contentType)
				await next()
			})
		})
		adapter.useBodyParser('json', false, { limit: 10 })
		adapter.initHttpServer({})

		expect((await postText(adapter, body)).status).toBe(status)
	})

	test.each([
		['a counted', false],
		['a Content-Length framed Node.js', true],
	])('keeps the early parsed body of %s request when middleware rewrites its Content-Type in place', async (_label, isNode) => {
		const rewritten = 'application/json; charset=utf-8'
		const adapter = createEchoAdapter({}, a => {
			a.useBodyParser('json', true, { limit: 100 })
			a.hono.use('*', async (ctx, next) => {
				ctx.req.raw.headers.set('content-type', rewritten)
				await next()
			})
		})
		adapter.initHttpServer({})
		adapter.post('/inspect', async (req, ctx) => {
			const nestReq = getNestHonoRequest(req)
			adapter.reply(ctx, {
				body: nestReq.body,
				rawBody: nestReq.rawBody?.toString('utf8'),
				// Read before `ctx.req.raw` creates the unread copy.
				type: nestReq.headers?.['content-type'],
				unread: await ctx.req.raw.text(),
				unreadType: ctx.req.raw.headers.get('content-type'),
			})
		})
		const send = (body: string) => {
			const headers = {
				'content-type': 'application/json',
				...(isNode && { 'content-length': `${body.length}` }),
			}
			return isNode
				? sendNodeRequest(adapter, { body, headers, path: '/inspect' })
				: adapter.hono.request('/inspect', { body, headers, method: 'POST' })
		}

		const small = await send('{"a":1}')
		const large = await send(JSON.stringify({ text: 'x'.repeat(100) }))

		expect(small.status).toBe(200)
		await expect(small.json()).resolves.toEqual({
			body: { a: 1 },
			rawBody: '{"a":1}',
			type: rewritten,
			unread: '{"a":1}',
			unreadType: rewritten,
		})
		expect(large.status).toBe(413)
	})

	test('enforces the lower limit of a rewritten Content-Type on an early parsed body', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.useBodyParser('json', true, { limit: 100 })
			a.useBodyParser('text', false, { limit: 4 })
			a.hono.use('/echo', async (ctx, next) => {
				ctx.req.raw.headers.set('content-type', 'text/plain')
				await next()
			})
		})
		adapter.initHttpServer({})

		const large = await postText(adapter, '{"a":1}', 'application/json')
		const small = await postText(adapter, '{}', 'application/json')

		expect(large.status).toBe(413)
		await expect(small.json()).resolves.toEqual({ body: {}, rawBody: '{}' })
	})

	test.each([
		['a parsed', undefined],
		['a skipBodyParserFor', ['/echo']],
	])('enforces the limit of a rewritten Content-Type on a framed body middleware already read, on %s route', async (_label, skipBodyParserFor) => {
		const readBodies: string[] = []
		const adapter = createEchoAdapter({ skipBodyParserFor }, a => {
			a.hono.use('/echo', async (ctx, next) => {
				readBodies.push(await ctx.req.raw.text())
				ctx.req.raw.headers.set('content-type', 'application/json')
				await next()
			})
		})
		adapter.useBodyParser('json', false, { limit: 4 })
		adapter.initHttpServer({})

		const response = await sendNodeRequest(adapter, {
			body: '{"a":1}',
			headers: { 'content-length': '7', 'content-type': 'text/plain' },
		})

		expect(readBodies).toEqual(['{"a":1}'])
		expect(response.status).toBe(413)
		await expect(response.json()).resolves.toMatchObject({
			message: expect.stringContaining('Body size exceeded: 4 bytes. Size: 7'),
		})
	})

	test('drops the early parsed body of a request middleware replaced under a new Content-Type', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.useBodyParser('json', true, { limit: 100 })
			a.hono.use('/echo', async (ctx, next) => {
				ctx.req.raw = new Request(ctx.req.raw.url, {
					body: '{"replaced":true}',
					headers: { 'content-type': 'application/json; charset=utf-8' },
					method: 'POST',
				})
				await next()
			})
		})
		adapter.initHttpServer({})

		const response = await postText(adapter, '{"a":1}', 'application/json')

		await expect(response.json()).resolves.toEqual({
			body: { replaced: true },
			rawBody: '{"replaced":true}',
		})
	})

	test('scans a body rewritten to multipart that no parser reads', async () => {
		const adapter = createEchoAdapter({ multipartLimits: { files: 0 } }, a => {
			a.hono.use('*', async (ctx, next) => {
				ctx.req.raw.headers.set(
					'content-type',
					'multipart/form-data; boundary=b'
				)
				await next()
			})
		})
		adapter.initHttpServer({ bodyParser: false })

		const response = await postText(
			adapter,
			'--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nx\r\n--b--\r\n'
		)

		expect(response.status).toBe(400)
	})

	/** Posts `body` in chunks, so the body limits have to count it. */
	function postChunked(adapter: HonoAdapter, body: string) {
		return adapter.hono.request('/echo', {
			body: new ReadableStream({
				start(controller) {
					controller.enqueue(new TextEncoder().encode(body))
					controller.close()
				},
			}),
			duplex: 'half',
			headers: { 'content-type': 'text/plain' },
			method: 'POST',
		} as RequestInit & { duplex: 'half' })
	}

	test.each([
		['application/json', '{"text":"longer than 10"}', 413],
		['application/json', '{"a":1}', 200],
		[
			'multipart/form-data; boundary=b',
			'--b\r\nContent-Disposition: form-data; name="f"; filename="a.txt"\r\n\r\nx\r\n--b--\r\n',
			400,
		],
	])('checks the bytes already read of a chunked body rewritten to %s against its limits', async (contentType, body, status) => {
		const useReader = vi.spyOn(ReadableStream.prototype, 'getReader')
		// No multipart parser, so only the limits can reject the form.
		const adapter = createEchoAdapter({ multipartLimits: { files: 0 } }, a => {
			a.hono.use('*', async (ctx, next) => {
				ctx.req.raw.headers.set('content-type', contentType)
				await next()
			})
		})
		adapter.useBodyParser('json', false, { limit: 10 })
		adapter.initHttpServer({ bodyParser: false })

		expect((await postChunked(adapter, body)).status).toBe(status)
		// Read once, by the body layer.
		expect(useReader).toHaveBeenCalledTimes(1)
	})

	test('states the counted size of a body already read, not a rewritten Content-Length', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.hono.use('*', async (ctx, next) => {
				ctx.req.raw.headers.set('content-type', 'application/json')
				ctx.req.raw.headers.set('content-length', '1')
				await next()
			})
		})
		adapter.useBodyParser('json', false, { limit: 4 })
		adapter.initHttpServer({})

		const response = await postChunked(adapter, '{"a":123}')

		expect(response.status).toBe(413)
		await expect(response.json()).resolves.toMatchObject({
			message:
				'Body size exceeded: 4 bytes. Size: 9 bytes. Method: POST. Path: /echo',
		})
	})

	test('states the framed length of a body, not a rewritten Content-Length', async () => {
		const adapter = createEchoAdapter()
		adapter.addSecurityHook(request => {
			request.raw.headers.set('content-length', '1')
			return
		})
		adapter.useBodyParser('json', false, { limit: 4 })
		adapter.initHttpServer({})

		const response = await sendNodeRequest(adapter, {
			body: '{"a":123}',
			headers: { 'content-length': '9', 'content-type': 'application/json' },
		})

		expect(response.status).toBe(413)
		await expect(response.json()).resolves.toMatchObject({
			message:
				'Body size exceeded: 4 bytes. Size: 9 bytes. Method: POST. Path: /echo',
		})
	})

	test('runs deferred parsing once for a route behind the parse layer', async () => {
		const adapter = createEchoAdapter({}, a => {
			a.hono.use('*', (_ctx, next) => next())
		})
		adapter.initHttpServer({})
		const matchSpy = vi.spyOn(ParserRegistry.prototype, 'match')

		const response = await postText(adapter, '{"a":1}', 'application/json')

		await expect(response.json()).resolves.toEqual({ body: { a: 1 } })
		// Once in the body layer and once in the parse layer.
		expect(matchSpy).toHaveBeenCalledTimes(2)
	})

	test('rejects a duplicate Content-Type on a bodyless HEAD request with deferred parsing', async () => {
		const adapter = new HonoAdapter()
		adapter.hono.use('/item', (_ctx, next) => next())
		adapter.initHttpServer({})
		adapter.setErrorHandler((error, _req, ctx) => {
			adapter.status(
				ctx,
				error instanceof HttpException ? error.getStatus() : 500
			)
			adapter.reply(ctx, { message: error.message })
		})
		adapter.head('/item', (_req, ctx) => {
			adapter.reply(ctx, undefined, 204)
		})

		const response = await sendNodeRequest(adapter, {
			headers: { 'content-type': 'application/json' },
			method: 'HEAD',
			path: '/item',
			rawHeaders: [
				'Content-Type',
				'application/json',
				'Content-Type',
				'text/plain',
			],
		})

		expect(adapter.hono.routes.length).toBeGreaterThan(2)
		expect(response.status).toBe(400)
	})
})

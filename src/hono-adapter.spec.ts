import { EventEmitter } from 'node:events'
import { Server } from 'node:http'
import type { Server as HttpsServer } from 'node:https'
import { PassThrough } from 'node:stream'
import { serveStatic } from '@hono/node-server/serve-static'
import { Logger, RequestMethod } from '@nestjs/common'
import type {
	CorsOptions,
	CustomOrigin,
} from '@nestjs/common/interfaces/external/cors-options.interface'
import type { Context } from 'hono'
import { setBunIdleTimeout } from './helpers/bun-server'
import { getNestHonoRequest, type NestHonoRequest } from './helpers/request'
import { HonoAdapter } from './hono-adapter'

vi.mock('@hono/node-server/serve-static', () => ({
	serveStatic: vi.fn(() => async () => new Response('static')),
}))

type StaticCorsOrigin = Exclude<CorsOptions['origin'], CustomOrigin | undefined>

const TRUSTED_ORIGIN_REGEX = /^https:\/\/trusted\.test$/

beforeEach(() => {
	vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
	vi.restoreAllMocks()
	vi.unstubAllGlobals()
})

function createInitializedAdapter(
	options?: ConstructorParameters<typeof HonoAdapter>[0]
) {
	const adapter = new HonoAdapter(options)
	adapter.initHttpServer({})
	return adapter
}

async function requestWithCapturedBody(
	adapter: HonoAdapter,
	path: string,
	init?: RequestInit
) {
	let capturedRequest: NestHonoRequest | undefined

	adapter.post(path, req => {
		capturedRequest = getNestHonoRequest(req)
	})

	await adapter.hono.request(path, { method: 'POST', ...init })

	if (!capturedRequest) throw new Error('Request was not captured')
	return capturedRequest
}

describe('HonoAdapter', () => {
	test('exposes the Hono instance and parser registration state', () => {
		const adapter = new HonoAdapter()
		const useBodyParserSpy = vi.spyOn(adapter, 'useBodyParser')

		expect(adapter.hono).toBe(adapter.getInstance())
		expect(adapter.isParserRegistered).toBe(false)

		adapter.registerParserMiddleware()
		adapter.registerParserMiddleware()

		expect(adapter.isParserRegistered).toBe(true)
		expect(useBodyParserSpy).toHaveBeenCalledTimes(4)
	})

	test('registers missing default parsers after a custom parser', () => {
		const adapter = new HonoAdapter()
		const useBodyParserSpy = vi.spyOn(adapter, 'useBodyParser')

		adapter.useBodyParser('text', false)
		adapter.registerParserMiddleware()
		adapter.registerParserMiddleware()

		expect(useBodyParserSpy.mock.calls.map(([type]) => type)).toEqual([
			'text',
			'urlencoded',
			'json',
			'multipart/form-data',
		])
	})

	test('registers all non-HEAD HTTP route helpers', async () => {
		const adapter = new HonoAdapter()
		const methods = [
			'copy',
			'delete',
			'get',
			'lock',
			'mkcol',
			'move',
			'options',
			'patch',
			'post',
			'propfind',
			'proppatch',
			'put',
			'search',
			'unlock',
		] as const

		for (const method of methods) {
			adapter[method](`/${method}`, async (_req, ctx) => {
				await adapter.reply(ctx, method)
			})
		}
		adapter.all('/all', async (_req, ctx) => {
			await adapter.reply(ctx, 'all')
		})

		for (const method of methods) {
			const response = await adapter.hono.request(`/${method}`, {
				method: method.toUpperCase(),
			})
			await expect(response.text()).resolves.toBe(method)
		}

		await expect(
			(await adapter.hono.request('/all', { method: 'POST' })).text()
		).resolves.toBe('all')
	})

	test('registers explicit HEAD route helpers', async () => {
		const adapter = new HonoAdapter()

		adapter.get('/head', async (_req, ctx) => {
			ctx.header('x-handler', 'get')
			await adapter.reply(ctx, 'get')
		})
		adapter.head('/head', async (_req, ctx) => {
			ctx.header('x-handler', 'head')
			await adapter.reply(ctx, undefined, 204)
		})

		const headResponse = await adapter.hono.request('/head', { method: 'HEAD' })
		expect(headResponse.status).toBe(204)
		expect(headResponse.headers.get('x-handler')).toBe('head')
	})

	test.each([
		['GET route first', true],
		['HEAD route first', false],
	])('falls back to GET when explicit HEAD routes reject the request (%s)', async (_case, getFirst) => {
		const adapter = new HonoAdapter()
		const handlerCalls = new Map<string, number>()
		const registerHostRoute = (
			method: 'get' | 'head',
			host: string,
			handlerName: string
		) => {
			adapter[method]('/hosted', async (req, ctx, next) => {
				handlerCalls.set(handlerName, (handlerCalls.get(handlerName) ?? 0) + 1)
				if (req.header('host') !== host) {
					await next()
					return
				}
				adapter.setHeader(ctx, 'x-handler', handlerName)
				await adapter.reply(ctx, handlerName)
			})
		}
		const registerHostA = () => {
			registerHostRoute('get', 'a.test', 'a-get')
			registerHostRoute('head', 'a.test', 'a-head')
		}
		const registerHostB = () => {
			registerHostRoute('get', 'b.test', 'b-get')
		}
		if (getFirst) {
			registerHostB()
			registerHostA()
		} else {
			registerHostA()
			registerHostB()
		}

		const requestHosted = (host: string, method: string) => {
			handlerCalls.clear()
			return adapter.hono.request('/hosted', { headers: { host }, method })
		}

		const hostBHeadResponse = await requestHosted('b.test', 'HEAD')
		expect(hostBHeadResponse.status).toBe(200)
		expect(hostBHeadResponse.headers.get('x-handler')).toBe('b-get')
		expect(handlerCalls.get('a-head')).toBe(1)
		expect(handlerCalls.get('b-get')).toBe(1)
		expect(Math.max(...handlerCalls.values())).toBe(1)

		const hostAHeadResponse = await requestHosted('a.test', 'HEAD')
		expect(hostAHeadResponse.status).toBe(200)
		expect(hostAHeadResponse.headers.get('x-handler')).toBe('a-head')
		expect(Object.fromEntries(handlerCalls)).toEqual({ 'a-head': 1 })

		const hostAGetResponse = await requestHosted('a.test', 'GET')
		await expect(hostAGetResponse.text()).resolves.toBe('a-get')
		expect(handlerCalls.get('a-get')).toBe(1)
		expect(handlerCalls.has('a-head')).toBe(false)
		expect(Math.max(...handlerCalls.values())).toBe(1)
	})

	test('cancels GET response streams used for HEAD fallback', async () => {
		const adapter = new HonoAdapter()
		const stream = new PassThrough()

		adapter.get('/stream', async (_req, ctx) => {
			await adapter.reply(ctx, stream)
		})

		const response = await adapter.hono.request('/stream', { method: 'HEAD' })

		expect(response.status).toBe(200)
		expect(response.body).toBeNull()
		expect(stream.destroyed).toBe(true)
	})

	test('answers HEAD without waiting for an unread clone of the response', async () => {
		const adapter = new HonoAdapter()
		const original = new Response('body', {
			headers: { 'x-cloned': 'yes' },
			status: 202,
		})
		const clone = original.clone()

		adapter.get('/cloned', async (_req, ctx) => {
			await adapter.reply(ctx, original)
		})

		const response = await adapter.hono.request('/cloned', { method: 'HEAD' })

		expect(response.status).toBe(202)
		expect(response.headers.get('x-cloned')).toBe('yes')
		expect(response.body).toBeNull()
		await expect(clone.text()).resolves.toBe('body')
	})

	test('emits request close when the client socket disconnects', async () => {
		const adapter = new HonoAdapter()
		const socket = new EventEmitter()
		const closeListener = vi.fn()

		adapter.get('/disconnect', (req, ctx) => {
			const on = getNestHonoRequest(req).on as (
				event: string,
				listener: () => void
			) => void
			on('close', closeListener)
			adapter.reply(ctx, new ReadableStream())
		})

		const response = await adapter.hono.request('/disconnect', undefined, {
			incoming: { headers: {}, httpVersionMajor: 1, socket },
		})
		const reader = response.body?.getReader()

		if (!reader) throw new Error('Expected a response body reader')
		const pendingRead = reader.read()
		socket.emit('close')

		await expect(pendingRead).resolves.toMatchObject({ done: true })
		expect(closeListener).toHaveBeenCalledOnce()
	})

	test('throws when a route handler is missing', () => {
		const adapter = new HonoAdapter()

		expect(() => adapter.get('/missing')).toThrow('Route handler is required')
	})

	test('supports handler-only route overloads', async () => {
		const adapter = new HonoAdapter()

		adapter.get(async (_req, ctx) => {
			await adapter.reply(ctx, 'handler-only')
		})

		await expect((await adapter.hono.request('/')).text()).resolves.toBe(
			'handler-only'
		)
	})

	test('runs handler-only use middleware globally', async () => {
		const adapter = new HonoAdapter()

		adapter.use((_req, ctx, next) => {
			ctx.header('x-global', 'yes')
			next()
		})
		adapter.get('/nested', async (_req, ctx) => {
			await adapter.reply(ctx, 'ok')
		})

		expect(
			(await adapter.hono.request('/nested')).headers.get('x-global')
		).toBe('yes')
	})

	test('preserves explicit global use wildcard paths', async () => {
		const adapter = new HonoAdapter()

		adapter.use('*', (_req, ctx, next) => {
			ctx.header('x-global-wildcard', 'ran')
			next()
		})
		adapter.get('/wildcard-target', async (_req, ctx) => {
			await adapter.reply(ctx, 'ok')
		})

		const response = await adapter.hono.request('/wildcard-target')

		expect(response.headers.get('x-global-wildcard')).toBe('ran')
	})

	test('preserves responses returned directly from route handlers', async () => {
		const adapter = new HonoAdapter()

		adapter.get(
			'/direct-response',
			() =>
				new Response('direct', {
					headers: { 'x-direct': 'yes' },
					status: 202,
				})
		)

		const response = await adapter.hono.request('/direct-response')

		expect(response.status).toBe(202)
		expect(response.headers.get('x-direct')).toBe('yes')
		await expect(response.text()).resolves.toBe('direct')
	})

	test('preserves repeated response headers in the SSE facade', async () => {
		const adapter = new HonoAdapter()
		let setCookies: unknown

		adapter.get('/sse-headers', (_req, ctx) => {
			ctx.res.headers.append('set-cookie', 'a=1')
			ctx.res.headers.append('set-cookie', 'b=2')
			const getHeaders = (
				ctx as Context & {
					getHeaders?: () => Record<string, unknown>
				}
			).getHeaders
			setCookies = getHeaders?.()['set-cookie']
			adapter.reply(ctx, 'ok')
		})

		await adapter.hono.request('/sse-headers')

		expect(setCookies).toEqual(['a=1', 'b=2'])
	})

	test('runs use middleware before routes', async () => {
		const adapter = new HonoAdapter()

		adapter.use('/scoped', (_req, ctx, next) => {
			ctx.header('x-middleware', 'ran')
			setTimeout(next, 10)
		})
		adapter.get('/scoped/route', async (_req, ctx) => {
			await adapter.reply(ctx, 'ok')
		})

		expect(
			(await adapter.hono.request('/scoped/route')).headers.get('x-middleware')
		).toBe('ran')
	})

	test('normalizes request metadata for route handlers', async () => {
		const adapter = new HonoAdapter({ trustProxy: true })
		let capturedRequest: NestHonoRequest | undefined

		adapter.get('/users/:id', req => {
			capturedRequest = getNestHonoRequest(req)
		})

		await adapter.hono.request('/users/123?tab=profile', {
			headers: {
				host: 'example.test',
				'x-forwarded-for': '203.0.113.10, 10.0.0.1',
			},
		})

		expect(capturedRequest).toMatchObject({
			baseUrl: '/users/123',
			headers: expect.objectContaining({ host: 'example.test' }),
			ip: '10.0.0.1',
			params: { id: '123' },
			query: { tab: 'profile' },
		})
	})

	test('supports named wildcard params from Nest route patterns', async () => {
		const adapter = new HonoAdapter()
		let capturedRequest: NestHonoRequest | undefined

		adapter.delete('/*path', req => {
			capturedRequest = getNestHonoRequest(req)
		})

		const response = await adapter.hono.request('/world/who%3F', {
			method: 'DELETE',
		})

		expect(response.status).toBe(200)
		expect(capturedRequest).toMatchObject({
			params: { path: 'world/who?' },
		})
	})

	test('expands Nest optional route groups without corrupting the router', async () => {
		const adapter = new HonoAdapter()

		adapter.get('/users{/:id}', async (req, ctx) => {
			await adapter.reply(ctx, getNestHonoRequest(req).params?.id ?? 'all')
		})
		adapter.get('/plain', async (_req, ctx) => {
			await adapter.reply(ctx, 'plain')
		})

		await expect((await adapter.hono.request('/users')).text()).resolves.toBe(
			'all'
		)
		await expect(
			(await adapter.hono.request('/users/42')).text()
		).resolves.toBe('42')
		await expect((await adapter.hono.request('/plain')).text()).resolves.toBe(
			'plain'
		)
	})

	test('expands Nest optional literal suffixes after parameters', async () => {
		const adapter = new HonoAdapter()

		adapter.get('/file/:name{.json}', async (req, ctx) => {
			await adapter.reply(ctx, getNestHonoRequest(req).params?.name)
		})

		await expect(
			(await adapter.hono.request('/file/report')).text()
		).resolves.toBe('report')
		await expect(
			(await adapter.hono.request('/file/report.json')).text()
		).resolves.toBe('report')
		await expect(
			(await adapter.hono.request('/file/.json')).text()
		).resolves.toBe('.json')
	})

	test('preserves Hono parameter constraints while expanding Nest groups', async () => {
		const adapter = new HonoAdapter()

		adapter.get('/numeric/:id{[0-9]+}', async (_req, ctx) => {
			await adapter.reply(ctx, 'numeric')
		})

		expect((await adapter.hono.request('/numeric/123')).status).toBe(200)
		expect((await adapter.hono.request('/numeric/abc')).status).toBe(404)
	})

	test('keeps headers and cookies set by Hono middleware registered before Nest routes', async () => {
		const adapter = new HonoAdapter()
		adapter.hono.use(async (ctx, next) => {
			ctx.header('x-pre-registered', 'yes')
			ctx.header('set-cookie', 'session=abc; Path=/', { append: true })
			await next()
		})
		adapter.initHttpServer({})
		adapter.get('/json', (_req, ctx) => {
			adapter.reply(ctx, { ok: true })
		})
		adapter.get('/text', (_req, ctx) => {
			adapter.reply(ctx, 'plain')
		})

		for (const path of ['/json', '/text']) {
			const response = await adapter.hono.request(path)

			expect(response.headers.get('x-pre-registered')).toBe('yes')
			expect(response.headers.getSetCookie()).toEqual(['session=abc; Path=/'])
		}
	})

	test('merges context headers into native and streaming Response replies', async () => {
		const adapter = new HonoAdapter() as HonoAdapter & {
			registerSecurityHook(hook: Function): void
		}
		adapter.registerSecurityHook(
			(
				_request: unknown,
				response: { setHeader(name: string, value: string): void }
			) => {
				response.setHeader('x-content-type-options', 'nosniff')
				return
			}
		)
		adapter.initHttpServer({})
		adapter.get('/native', (_req, ctx) => {
			adapter.reply(ctx, new Response('native'))
		})
		adapter.get('/stream', (_req, ctx) => {
			adapter.reply(
				ctx,
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('streamed'))
						controller.close()
					},
				})
			)
		})

		for (const [path, body] of [
			['/native', 'native'],
			['/stream', 'streamed'],
		] as const) {
			const response = await adapter.hono.request(path)

			expect(response.headers.get('x-content-type-options')).toBe('nosniff')
			await expect(response.text()).resolves.toBe(body)
		}
	})

	test('reads Nest request headers from a request replaced by earlier Hono middleware', async () => {
		const adapter = new HonoAdapter()
		adapter.hono.use(async (ctx, next) => {
			const headers = new Headers(ctx.req.raw.headers)
			headers.delete('authorization')
			headers.set('x-replaced', 'yes')
			ctx.req.raw = new Request(ctx.req.raw.url, {
				headers,
				method: ctx.req.raw.method,
			})
			await next()
		})
		adapter.initHttpServer({})
		let captured: NestHonoRequest | undefined
		adapter.get('/headers', (req, ctx) => {
			captured = getNestHonoRequest(req)
			adapter.reply(ctx, 'ok')
		})

		await adapter.hono.request('/headers', {
			headers: { authorization: 'Bearer secret' },
		})

		expect(captured?.headers?.authorization).toBeUndefined()
		expect(captured?.headers?.['x-replaced']).toBe('yes')
		expect(
			(captured as unknown as Context['req']).header('authorization')
		).toBeUndefined()
	})

	test('selects request size limits by the path of a request rewritten by earlier middleware', async () => {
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
			adapter.status(
				ctx,
				(error as { getStatus?: () => number }).getStatus?.() ?? 500
			)
			adapter.reply(ctx, { message: error.message })
		})
		adapter.post('/upload', (_req, ctx) => {
			adapter.reply(ctx, 'accepted')
		})

		const response = await adapter.hono.request('/upload', {
			body: '123456',
			headers: { 'content-type': 'text/plain' },
			method: 'POST',
		})

		expect(response.status).toBe(413)
	})

	test('preserves request IP values that were already set upstream', async () => {
		const adapter = new HonoAdapter({ trustProxy: true })
		let capturedRequest: NestHonoRequest | undefined

		adapter.hono.use('/meta', async (ctx, next) => {
			getNestHonoRequest(ctx.req).ip = '192.0.2.10'
			await next()
		})
		adapter.get('/meta', req => {
			capturedRequest = getNestHonoRequest(req)
		})

		await adapter.hono.request('/meta', {
			headers: { 'x-forwarded-for': '203.0.113.10' },
		})

		expect(capturedRequest?.ip).toBe('192.0.2.10')
	})

	test('preserves raw request bodies for downstream consumers after parsing', async () => {
		const adapter = createInitializedAdapter()
		const bodyText = JSON.stringify({ ok: true })

		const req = (await requestWithCapturedBody(adapter, '/json', {
			body: bodyText,
			headers: { 'content-type': 'application/json' },
		})) as NestHonoRequest & { raw: Request }

		expect(req.body).toEqual({ ok: true })
		await expect(req.raw.text()).resolves.toBe(bodyText)
	})

	test('leaves request bodies untouched when bodyParser is disabled', async () => {
		const adapter = new HonoAdapter()
		adapter.initHttpServer({ bodyParser: false })

		const req = await requestWithCapturedBody(adapter, '/json', {
			body: JSON.stringify({ ok: true }),
			headers: { 'content-type': 'application/json' },
		})

		expect(req.body).toBeUndefined()
	})

	test('skips body parsing for configured path segments only', async () => {
		const skipAdapter = createInitializedAdapter({
			skipBodyParserFor: ['/api/auth'],
		})
		const skippedRequest = await requestWithCapturedBody(
			skipAdapter,
			'/api/auth',
			{
				body: JSON.stringify({ skipped: true }),
				headers: { 'content-type': 'application/json' },
			}
		)
		const siblingAdapter = createInitializedAdapter({
			skipBodyParserFor: ['/api/auth'],
		})
		const parsedSiblingRequest = await requestWithCapturedBody(
			siblingAdapter,
			'/api/authentication',
			{
				body: JSON.stringify({ parsed: true }),
				headers: { 'content-type': 'application/json' },
			}
		)

		expect(skippedRequest.body).toBeUndefined()
		expect(parsedSiblingRequest.body).toEqual({ parsed: true })
	})

	test('applies request size limits through initialized middleware', async () => {
		const adapter = createInitializedAdapter({
			requestSizeLimits: [
				{ path: '/upload', maxBytes: 3, errorMessage: 'Upload too large' },
			],
		})
		adapter.hono.onError(err => {
			throw err
		})

		adapter.post('/upload', async (_req, ctx) => {
			await adapter.reply(ctx, 'ok')
		})

		await expect(
			adapter.hono.request('/upload', {
				body: 'hello',
				headers: {
					'content-length': '5',
					'content-type': 'text/plain',
				},
				method: 'POST',
			})
		).rejects.toMatchObject({ message: 'Upload too large' })
	})

	test.each<[string, number | { limit: string }, string, boolean]>([
		['numeric', 3, 'hello', true],
		['string unit', { limit: '3b' }, 'hello', false],
		['zero-byte', { limit: '0b' }, 'x', false],
		['fractional', { limit: '.004kb' }, 'hello', false],
	])('enforces %s Nest body parser limits', async (_case, limit, body, scoped) => {
		const adapter = new HonoAdapter()

		adapter.useBodyParser('text/plain', false, limit)
		adapter.hono.onError(err => {
			throw err
		})
		adapter.post('/limited', async (_req, ctx) => {
			await adapter.reply(ctx, 'ok')
		})

		await expect(
			adapter.hono.request('/limited', {
				body,
				headers: { 'content-type': 'text/plain' },
				method: 'POST',
			})
		).rejects.toBeInstanceOf(Error)

		if (scoped) {
			expect(
				(
					await adapter.hono.request('/limited', {
						body: '{"long":true}',
						headers: { 'content-type': 'application/json' },
						method: 'POST',
					})
				).status
			).toBe(200)
		}
	})

	test.each([
		'5eb',
		'10 mib',
		'large',
	])('rejects invalid Nest body parser limit %s', limit => {
		expect(() =>
			new HonoAdapter().useBodyParser('json', false, { limit })
		).toThrow(`Invalid body parser limit: ${limit}`)
	})

	test('replies with JSON, text, buffers, empty bodies, and prebuilt responses', async () => {
		const adapter = new HonoAdapter()

		adapter.get('/json', async (_req, ctx) => {
			await adapter.reply(ctx, { ok: true }, 201)
		})
		adapter.get('/text', async (_req, ctx) => {
			await adapter.reply(ctx, 'hello')
		})
		adapter.get('/buffer', async (_req, ctx) => {
			await adapter.reply(ctx, Buffer.from('abc'))
		})
		adapter.get('/empty', async (_req, ctx) => {
			await adapter.reply(ctx, undefined, 204)
		})
		adapter.get('/response', async (_req, ctx) => {
			await adapter.reply(
				ctx,
				new Response('prebuilt', {
					headers: { 'x-prebuilt': 'yes' },
					status: 202,
				})
			)
		})

		const jsonResponse = await adapter.hono.request('/json')
		expect(jsonResponse.status).toBe(201)
		await expect(jsonResponse.json()).resolves.toEqual({ ok: true })

		await expect((await adapter.hono.request('/text')).text()).resolves.toBe(
			'hello'
		)

		const bufferResponse = await adapter.hono.request('/buffer')
		expect(bufferResponse.headers.get('content-type')).toBe(
			'application/octet-stream'
		)
		await expect(bufferResponse.text()).resolves.toBe('abc')

		expect((await adapter.hono.request('/empty')).status).toBe(204)

		const prebuiltResponse = await adapter.hono.request('/response')
		expect(prebuiltResponse.status).toBe(202)
		expect(prebuiltResponse.headers.get('x-prebuilt')).toBe('yes')
		await expect(prebuiltResponse.text()).resolves.toBe('prebuilt')
	})

	test.each([
		[undefined, 'application/json', '{"ok":true}'],
		['text/plain', 'application/json', '{"ok":true}'],
		['application/vnd.api+json', 'application/vnd.api+json', '{"ok":true}'],
		['text/html', 'text/html', '[object Object]'],
	])('maps object replies with content type %s', async (contentType, expectedType, expectedBody) => {
		const adapter = new HonoAdapter()

		adapter.get('/object', (_req, ctx) => {
			if (contentType) ctx.header('content-type', contentType)
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/object')

		expect(response.headers.get('content-type')).toBe(expectedType)
		await expect(response.text()).resolves.toBe(expectedBody)
	})

	test('builds lightweight node-server responses for Node requests', async () => {
		const adapter = new HonoAdapter()
		let reply: Response | undefined

		adapter.get('/node', (_req, ctx) => {
			adapter.reply(ctx, { ok: true })
			reply = ctx.res
		})

		const response = await adapter.hono.request('/node', undefined, {
			incoming: {
				headers: {},
				httpVersionMajor: 1,
				socket: new EventEmitter(),
			},
		})

		expect(reply).toBeInstanceOf(Response)
		expect(reply?.constructor).not.toBe(Response)
		expect(response.headers.get('content-type')).toBe('application/json')
		await expect(response.json()).resolves.toEqual({ ok: true })
	})

	test('warns and forces JSON content type for error-like objects', async () => {
		const warnSpy = vi
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined)
		const adapter = new HonoAdapter()

		adapter.get('/error-body', async (_req, ctx) => {
			ctx.header('content-type', 'text/plain')
			await adapter.reply(ctx, { statusCode: 500, message: 'nope' })
		})

		const response = await adapter.hono.request('/error-body')

		expect(warnSpy).toHaveBeenCalledOnce()
		expect(response.headers.get('content-type')).toContain('application/json')
		await expect(response.json()).resolves.toEqual({
			message: 'nope',
			statusCode: 500,
		})
	})

	test('preserves structured JSON content types for error responses', async () => {
		const warnSpy = vi
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined)
		const adapter = new HonoAdapter()

		adapter.get('/problem', async (_req, ctx) => {
			ctx.header('content-type', 'application/problem+json')
			await adapter.reply(ctx, { detail: 'nope', statusCode: 400 }, 400)
		})

		const response = await adapter.hono.request('/problem')

		expect(warnSpy).not.toHaveBeenCalled()
		expect(response.headers.get('content-type')).toBe(
			'application/problem+json'
		)
		await expect(response.json()).resolves.toEqual({
			detail: 'nope',
			statusCode: 400,
		})
	})

	test('gets, sets, and appends headers', async () => {
		const adapter = new HonoAdapter()

		adapter.get('/headers', async (_req, ctx) => {
			await adapter.setHeader(ctx, 'x-one', '1')
			await adapter.appendHeader(ctx, 'x-many', 'a')
			await adapter.appendHeader(ctx, 'x-many', 'b')
			await adapter.reply(ctx, await adapter.getHeader(ctx, 'x-one'))
		})

		const response = await adapter.hono.request('/headers')

		expect(response.headers.get('x-many')).toBe('a, b')
		await expect(response.text()).resolves.toBe('1')
	})

	test('redirects with requested status and URL', async () => {
		const adapter = new HonoAdapter()

		adapter.get('/redirect', async (_req, ctx) => {
			await adapter.redirect(ctx, 302, '/target')
		})

		const response = await adapter.hono.request('/redirect')

		expect(response.status).toBe(302)
		expect(response.headers.get('location')).toBe('/target')
	})

	test('reports finalized headers and request host', async () => {
		const adapter = new HonoAdapter()
		let finalizedBeforeReply: boolean | undefined
		let finalizedAfterReply: boolean | undefined
		let hostname: string | undefined

		adapter.get('/state', async (_req, ctx) => {
			finalizedBeforeReply = await adapter.isHeadersSent(ctx)
			hostname = await adapter.getRequestHostname(ctx)
			await adapter.reply(ctx, 'ok')
			finalizedAfterReply = await adapter.isHeadersSent(ctx)
		})

		await adapter.hono.request('/state', { headers: { host: 'example.test' } })

		expect(finalizedBeforeReply).toBe(false)
		expect(finalizedAfterReply).toBe(true)
		expect(hostname).toBe('example.test')
	})

	test('runs custom error and not found handlers', async () => {
		const adapter = new HonoAdapter()

		adapter.setErrorHandler(async (err, _req, ctx) => {
			await adapter.reply(ctx, { message: err.message }, 418)
		})
		adapter.setNotFoundHandler(async (_req, ctx) => {
			await adapter.setHeader(ctx, 'x-not-found', 'yes')
		})
		adapter.get('/boom', () => {
			throw new Error('boom')
		})

		const errorResponse = await adapter.hono.request('/boom')
		expect(errorResponse.status).toBe(418)
		await expect(errorResponse.json()).resolves.toEqual({ message: 'boom' })

		const notFoundResponse = await adapter.hono.request('/missing')
		expect(notFoundResponse.status).toBe(404)
		expect(notFoundResponse.headers.get('x-not-found')).toBe('yes')
		await expect(notFoundResponse.text()).resolves.toBe('Not Found')
	})

	test('registers static assets and CORS middleware', async () => {
		const adapter = new HonoAdapter()
		const staticOptions = { root: './public' }
		const corsOptions = { origin: 'https://example.test' }

		adapter.enableCors(corsOptions)
		adapter.useStaticAssets('/assets/*', staticOptions)
		adapter.post('/assets/app.js', async (_req, ctx) => {
			await adapter.reply(ctx, 'controller')
		})

		expect(serveStatic).toHaveBeenCalledWith(staticOptions)

		const response = await adapter.hono.request('/assets/app.js', {
			headers: { origin: 'https://example.test' },
		})

		expect(response.headers.get('access-control-allow-origin')).toBe(
			'https://example.test'
		)
		await expect(response.text()).resolves.toBe('static')
		await expect(
			(await adapter.hono.request('/assets/app.js', { method: 'POST' })).text()
		).resolves.toBe('controller')
		expect(staticOptions).toEqual({ root: './public' })
		expect(corsOptions).toEqual({ origin: 'https://example.test' })
	})

	test('cancels static response streams when the client disconnects', async () => {
		const socket = new EventEmitter()
		const cancel = vi.fn()
		vi.mocked(serveStatic).mockReturnValueOnce(
			async () => new Response(new ReadableStream({ cancel }))
		)
		const adapter = new HonoAdapter()
		adapter.useStaticAssets('/assets/*', { root: './public' })

		const response = await adapter.hono.request('/assets/app.js', undefined, {
			incoming: { headers: {}, httpVersionMajor: 1, socket },
		})
		const reader = response.body?.getReader()

		if (!reader) throw new Error('Expected a response body reader')
		const pendingRead = reader.read()
		socket.emit('close')

		await expect(pendingRead).resolves.toMatchObject({ done: true })
		expect(cancel).toHaveBeenCalledOnce()
	})

	test('translates restrictive Nest CORS options and delegates', async () => {
		const defaultAdapter = new HonoAdapter()
		defaultAdapter.enableCors()
		const defaultResponse = await defaultAdapter.hono.request('/target', {
			headers: {
				'access-control-request-method': 'POST',
				origin: 'https://example.test',
			},
			method: 'OPTIONS',
		})
		expect(
			defaultResponse.headers.get('access-control-allow-methods')
		).toContain('POST')

		const optionsAdapter = new HonoAdapter()
		optionsAdapter.enableCors({
			allowedHeaders: ['content-type'],
			exposedHeaders: ['x-result'],
			methods: ['POST'],
			origin: TRUSTED_ORIGIN_REGEX,
		})

		const allowedResponse = await optionsAdapter.hono.request('/target', {
			headers: {
				'access-control-request-headers': 'authorization',
				'access-control-request-method': 'DELETE',
				origin: 'https://trusted.test',
			},
			method: 'OPTIONS',
		})
		expect(allowedResponse.headers.get('access-control-allow-origin')).toBe(
			'https://trusted.test'
		)
		expect(allowedResponse.headers.get('access-control-allow-methods')).toBe(
			'POST'
		)
		expect(allowedResponse.headers.get('access-control-allow-headers')).toBe(
			'content-type'
		)

		const delegateAdapter = new HonoAdapter()
		delegateAdapter.enableCors((_request, callback) => {
			callback(null, { origin: 'https://trusted.test' })
		})
		const rejectedResponse = await delegateAdapter.hono.request('/target', {
			headers: { origin: 'https://attacker.test' },
		})
		expect(rejectedResponse.headers.has('access-control-allow-origin')).toBe(
			false
		)
	})

	test.each<[string, NonNullable<Parameters<HonoAdapter['enableCors']>[0]>]>([
		['static', { origin: false }],
		[
			'callback',
			{
				origin: (_origin, callback) => {
					callback(null, false)
				},
			},
		],
		[
			'empty callback',
			{
				origin: (_origin, callback) => {
					callback(null)
				},
			},
		],
		[
			'delegate',
			(_request, callback) => {
				callback(null, { origin: false })
			},
		],
	])('bypasses CORS disabled by a %s origin', async (_case, corsOptions) => {
		const adapter = new HonoAdapter()
		adapter.enableCors(corsOptions)
		adapter.options('/target', async (_req, ctx) => {
			await adapter.reply(ctx, 'controller')
		})

		const response = await adapter.hono.request('/target', {
			headers: {
				'access-control-request-method': 'POST',
				origin: 'https://example.test',
			},
			method: 'OPTIONS',
		})

		expect(response.status).toBe(200)
		expect(response.headers.has('access-control-allow-origin')).toBe(false)
		await expect(response.text()).resolves.toBe('controller')
	})

	test.each<[string, CustomOrigin, string, string | null]>([
		[
			'true',
			(_origin, callback) => callback(null, true),
			'https://a.test',
			'https://a.test',
		],
		[
			'wildcard',
			(_origin, callback) => callback(null, '*'),
			'https://a.test',
			'*',
		],
		[
			'matching string',
			(_origin, callback) => callback(null, 'https://a.test'),
			'https://a.test',
			'https://a.test',
		],
		[
			'mismatched string',
			(_origin, callback) => callback(null, 'https://a.test'),
			'https://b.test',
			null,
		],
		[
			'matching RegExp',
			(_origin, callback) => callback(null, TRUSTED_ORIGIN_REGEX),
			'https://trusted.test',
			'https://trusted.test',
		],
		[
			'mismatched RegExp',
			(_origin, callback) => callback(null, TRUSTED_ORIGIN_REGEX),
			'https://attacker.test',
			null,
		],
	])('applies CORS callback origin %s', async (_case, origin, requestOrigin, allowedOrigin) => {
		const adapter = new HonoAdapter()
		adapter.enableCors({ origin })

		const response = await adapter.hono.request('/target', {
			headers: {
				'access-control-request-method': 'POST',
				origin: requestOrigin,
			},
			method: 'OPTIONS',
		})

		expect(response.status).toBe(204)
		expect(response.headers.get('access-control-allow-origin')).toBe(
			allowedOrigin
		)
	})

	test.each<[string, StaticCorsOrigin, string, string | null]>([
		[
			'array with a literal wildcard',
			['https://app.test', '*'],
			'https://attacker.test',
			null,
		],
		[
			'array with a literal wildcard and a wildcard origin',
			['https://app.test', '*'],
			'*',
			'*',
		],
		[
			'array with a matching string',
			['https://app.test', '*'],
			'https://app.test',
			'https://app.test',
		],
		[
			'array with a matching RegExp',
			['https://app.test', TRUSTED_ORIGIN_REGEX],
			'https://trusted.test',
			'https://trusted.test',
		],
		['wildcard string', '*', 'https://attacker.test', '*'],
		['true', true, 'https://attacker.test', 'https://attacker.test'],
	])('applies credentialed static CORS origin %s', async (_case, origin, requestOrigin, allowedOrigin) => {
		const adapter = new HonoAdapter()
		adapter.enableCors({ credentials: true, origin })

		const response = await adapter.hono.request('/target', {
			headers: {
				'access-control-request-method': 'POST',
				origin: requestOrigin,
			},
			method: 'OPTIONS',
		})

		expect(response.status).toBe(204)
		expect(response.headers.get('access-control-allow-origin')).toBe(
			allowedOrigin
		)
		expect(response.headers.get('access-control-allow-credentials')).toBe(
			'true'
		)
	})

	test('translates the standard Nest static root and prefix', () => {
		const adapter = new HonoAdapter()

		adapter.useStaticAssets('/tmp/public', { prefix: '/assets/' })

		expect(serveStatic).toHaveBeenCalledWith(
			expect.objectContaining({
				rewriteRequestPath: expect.any(Function),
				root: '/tmp/public',
			})
		)
	})

	test('creates middleware factories for Nest request methods', async () => {
		const adapter = new HonoAdapter()
		const getFactory = await adapter.createMiddlewareFactory(RequestMethod.GET)
		const headFactory = await adapter.createMiddlewareFactory(
			RequestMethod.HEAD
		)

		getFactory(
			'/factory',
			async (_req: unknown, ctx: Parameters<HonoAdapter['reply']>[0]) => {
				await adapter.reply(ctx, 'factory')
			}
		)
		headFactory(
			'/head',
			async (_req: unknown, ctx: Parameters<HonoAdapter['reply']>[0]) => {
				await adapter.reply(ctx, 'head')
			}
		)
		getFactory(
			'/wildcard/*path',
			async (
				req: NestHonoRequest,
				ctx: Parameters<HonoAdapter['reply']>[0]
			) => {
				await adapter.reply(ctx, req.params?.path)
			}
		)

		await expect((await adapter.hono.request('/factory')).text()).resolves.toBe(
			'factory'
		)
		expect(
			(await adapter.hono.request('/head', { method: 'HEAD' })).status
		).toBe(200)
		await expect(
			(await adapter.hono.request('/wildcard/one/two')).text()
		).resolves.toBe('one/two')
		await expect(
			adapter.createMiddlewareFactory(999 as RequestMethod)
		).resolves.toBeTypeOf('function')
		const unsupportedFactory = await adapter.createMiddlewareFactory(
			999 as RequestMethod
		)
		expect(() => unsupportedFactory('/unsupported', () => undefined)).toThrow(
			'Unsupported request method: 999'
		)
	})

	test('awaits conventional Nest middleware and normalizes its request', async () => {
		const adapter = new HonoAdapter()
		const getFactory = await adapter.createMiddlewareFactory(RequestMethod.GET)
		let query: NestHonoRequest['query']

		getFactory(
			'/middleware',
			(req: NestHonoRequest, _ctx: unknown, next: () => void) => {
				query = req.query
				return setTimeout(next, 10)
			}
		)
		adapter.get('/middleware', async (_req, ctx) => {
			await Promise.resolve()
			await adapter.reply(ctx, 'done')
		})

		const response = await adapter.hono.request('/middleware?tag=one&tag=two')

		expect(response.status).toBe(200)
		await expect(response.text()).resolves.toBe('done')
		expect(query).toEqual({ tag: ['one', 'two'] })
	})

	test('builds the query object without a prototype', async () => {
		const adapter = createInitializedAdapter()
		let query: NestHonoRequest['query']

		adapter.get('/query', (req, ctx) => {
			query = getNestHonoRequest(req).query
			adapter.reply(ctx, 'ok')
		})

		await adapter.hono.request(
			'/query?__proto__=polluted&toString=shadowed&constructor=value&tag=one&tag=two&empty'
		)

		expect(Object.getPrototypeOf(query)).toBeNull()
		expect(Object.getPrototypeOf({})).toBe(Object.prototype)
		expect(({} as Record<string, unknown>).polluted).toBeUndefined()
		expect({ ...(query as Record<string, unknown>) }).toEqual({
			['__proto__']: 'polluted',
			constructor: 'value',
			empty: '',
			tag: ['one', 'two'],
			toString: 'shadowed',
		})
	})

	test('returns delayed Nest middleware replies without next calls', async () => {
		const adapter = new HonoAdapter()
		const getFactory = await adapter.createMiddlewareFactory(RequestMethod.GET)
		let routeCalled = false

		getFactory('/delayed', (_req: unknown, ctx: Context) => {
			setTimeout(() => adapter.reply(ctx, 'delayed', 403), 10)
		})
		adapter.get('/delayed', async (_req, ctx) => {
			routeCalled = true
			await adapter.reply(ctx, 'route')
		})

		const response = await adapter.hono.request('/delayed')

		expect(response.status).toBe(403)
		await expect(response.text()).resolves.toBe('delayed')
		expect(routeCalled).toBe(false)
	}, 1000)

	test('propagates errors passed to Nest middleware next callbacks', async () => {
		const adapter = new HonoAdapter()
		const getFactory = await adapter.createMiddlewareFactory(RequestMethod.GET)
		let routeCalled = false

		getFactory(
			'/blocked',
			(_req: unknown, _ctx: unknown, next: (error?: unknown) => void) => {
				next(new Error('blocked'))
			}
		)
		adapter.get('/blocked', async (_req, ctx) => {
			routeCalled = true
			await adapter.reply(ctx, 'unsafe')
		})
		adapter.setErrorHandler(async (error, _req, ctx) => {
			await adapter.reply(ctx, { message: error.message }, 418)
		})

		const response = await adapter.hono.request('/blocked')

		expect(response.status).toBe(418)
		await expect(response.json()).resolves.toEqual({ message: 'blocked' })
		expect(routeCalled).toBe(false)
	})

	test('runs optional all-path Nest middleware once per request', async () => {
		const adapter = new HonoAdapter()
		const allFactory = await adapter.createMiddlewareFactory(RequestMethod.ALL)
		let calls = 0

		allFactory('/{*path}', (_req: unknown, _ctx: unknown, next: () => void) => {
			calls += 1
			next()
		})
		adapter.get('/', async (_req, ctx) => {
			await adapter.reply(ctx, 'root')
		})
		adapter.get('/nested', async (_req, ctx) => {
			await adapter.reply(ctx, 'nested')
		})

		expect((await adapter.hono.request('/')).status).toBe(200)
		expect(calls).toBe(1)
		expect((await adapter.hono.request('/nested')).status).toBe(200)
		expect(calls).toBe(2)
	})

	test('runs overlapping optional-segment Nest middleware once per request', async () => {
		const adapter = new HonoAdapter()
		const allFactory = await adapter.createMiddlewareFactory(RequestMethod.ALL)
		let calls = 0

		allFactory(
			'/api{/:id}{/:action}',
			(_req: unknown, _ctx: unknown, next: () => void) => {
				calls += 1
				next()
			}
		)
		adapter.get('/api/:id', async (_req, ctx) => {
			await adapter.reply(ctx, 'api')
		})

		expect((await adapter.hono.request('/api/123')).status).toBe(200)
		expect(calls).toBe(1)
	})

	test('returns request method, URL, adapter type, and unsupported method behavior', () => {
		const adapter = new HonoAdapter()
		const request = new Request('https://example.test/path?x=1', {
			method: 'POST',
		})

		expect(adapter.getRequestMethod(request as never)).toBe('POST')
		expect(adapter.getRequestUrl(request as never)).toBe('/path?x=1')
		expect(adapter.getType()).toBe('hono')
		expect(adapter.end()).toBeDefined()
		expect(() => adapter.render()).toThrow('Method not implemented.')
		expect(() => adapter.setViewEngine()).toThrow('Method not implemented.')
		expect(() =>
			adapter.applyVersionFilter(() => undefined, '1', {} as never)
		).toThrow('Versioning not yet supported in Hono')
	})

	test('initializes HTTP and HTTPS server factories and delegates listen and close', async () => {
		const httpAdapter = new HonoAdapter()
		httpAdapter.initHttpServer({})

		const httpServer = httpAdapter.getHttpServer() as Server
		const listenSpy = vi
			.spyOn(httpServer, 'listen')
			.mockReturnValue(httpServer as ReturnType<Server['listen']>)
		const closeSpy = vi
			.spyOn(httpServer, 'close')
			.mockImplementation(callback => {
				callback?.()
				return httpServer
			})
		const closeIdleConnectionsSpy = vi.spyOn(httpServer, 'closeIdleConnections')
		const closeAllConnectionsSpy = vi.spyOn(httpServer, 'closeAllConnections')

		expect(httpAdapter.listen(0)).toBe(httpServer)
		await expect(httpAdapter.close()).resolves.toBeUndefined()
		expect(listenSpy).toHaveBeenCalledWith(0)
		expect(closeSpy).toHaveBeenCalledOnce()
		expect(closeIdleConnectionsSpy).toHaveBeenCalledOnce()
		expect(closeAllConnectionsSpy).not.toHaveBeenCalled()

		const forceCloseAdapter = new HonoAdapter()
		forceCloseAdapter.initHttpServer({ forceCloseConnections: true })
		const forceCloseServer = forceCloseAdapter.getHttpServer() as Server
		vi.spyOn(forceCloseServer, 'close').mockImplementation(callback => {
			callback?.()
			return forceCloseServer
		})
		const forceCloseConnectionsSpy = vi.spyOn(
			forceCloseServer,
			'closeAllConnections'
		)
		await forceCloseAdapter.close()
		expect(forceCloseConnectionsSpy).toHaveBeenCalledOnce()

		const httpsAdapter = new HonoAdapter()
		httpsAdapter.initHttpServer({
			httpsOptions: {
				requestCert: true,
			},
		})

		expect(
			(httpsAdapter.getHttpServer() as HttpsServer & { requestCert: boolean })
				.requestCert
		).toBe(true)
	})

	test('serves through Bun.serve when the Bun runtime is selected', () => {
		const serve = vi.fn(() => ({ hostname: 'localhost', port: 3000 }))
		vi.stubGlobal('Bun', { serve })
		const adapter = new HonoAdapter({ bun: { idleTimeout: 30 } })
		adapter.initHttpServer({})

		expect(adapter.listen(3000)).toBe(adapter.getHttpServer())
		expect(adapter.getHttpServer()).not.toBeInstanceOf(Server)
		expect(serve).toHaveBeenCalledWith(
			expect.objectContaining({
				fetch: expect.any(Function),
				idleTimeout: 30,
				port: 3000,
			})
		)
	})

	test('keeps @hono/node-server when runtime node is forced on Bun', () => {
		vi.stubGlobal('Bun', { serve: vi.fn() })
		const adapter = new HonoAdapter({ runtime: 'node' })
		adapter.initHttpServer({})

		expect(adapter.getHttpServer()).toBeInstanceOf(Server)
	})

	test('rejects runtime bun outside Bun and unsupported Bun TLS options', () => {
		vi.stubGlobal('Bun', undefined)
		expect(() =>
			new HonoAdapter({ runtime: 'bun' }).initHttpServer({})
		).toThrow("HonoAdapter runtime 'bun' requires the Bun runtime")

		vi.stubGlobal('Bun', { serve: vi.fn() })
		expect(() =>
			new HonoAdapter().initHttpServer({
				httpsOptions: { pfx: Buffer.from('pfx') },
			})
		).toThrow("HonoAdapter runtime 'bun' does not support httpsOptions: pfx")
	})

	test('reads the client IP from Bun and disables its idle timeout for SSE', async () => {
		const adapter = createInitializedAdapter()
		const bunServer = {
			requestIP: vi.fn(() => ({ address: '127.0.0.1' })),
			timeout: vi.fn(),
		}
		let clientIp: unknown

		adapter.get('/events', (req, ctx) => {
			clientIp = getNestHonoRequest(req).ip
			const stream = (
				ctx as Context & {
					raw: PassThrough & {
						writeHead: (statusCode: number) => PassThrough
					}
				}
			).raw
			stream.writeHead(200).end('data: ok\n\n')
		})

		const response = await adapter.hono.request('/events', {}, bunServer)

		await expect(response.text()).resolves.toBe('data: ok\n\n')
		expect(clientIp).toBe('127.0.0.1')
		expect(bunServer.timeout).toHaveBeenCalledWith(expect.any(Request), 0)
	})

	test('restores the Bun idle timeout when an SSE stream ends', async () => {
		const adapter = createInitializedAdapter()
		const bunServer = { requestIP: vi.fn(() => null), timeout: vi.fn() }
		setBunIdleTimeout(bunServer, 255)

		adapter.get('/events', (_req, ctx) => {
			const stream = (
				ctx as Context & {
					raw: PassThrough & {
						writeHead: (statusCode: number) => PassThrough
					}
				}
			).raw
			stream.writeHead(200).end('data: ok\n\n')
		})

		const response = await adapter.hono.request('/events', {}, bunServer)

		await expect(response.text()).resolves.toBe('data: ok\n\n')
		expect(bunServer.timeout.mock.calls).toEqual([
			[expect.any(Request), 0],
			[expect.any(Request), 255],
		])
	})

	test('lifts the Bun idle timeout for a streamed reply until it ends', async () => {
		const adapter = createInitializedAdapter()
		const bunServer = { requestIP: vi.fn(() => null), timeout: vi.fn() }
		setBunIdleTimeout(bunServer, 30)
		let finish: () => void = () => undefined

		adapter.get('/stream', async (_req, ctx) => {
			await adapter.reply(
				ctx,
				new ReadableStream<string>({
					start(controller) {
						controller.enqueue('first')
						finish = () => controller.close()
					},
				})
			)
		})

		const response = await adapter.hono.request('/stream', {}, bunServer)
		const reader = response.body?.getReader()
		await reader?.read()

		expect(bunServer.timeout.mock.calls).toEqual([[expect.any(Request), 0]])

		finish()
		await reader?.read()

		expect(bunServer.timeout.mock.calls).toEqual([
			[expect.any(Request), 0],
			[expect.any(Request), 30],
		])
	})

	test('lifts the Bun idle timeout on the request Bun served after ctx.req.raw is replaced', async () => {
		const adapter = createInitializedAdapter()
		const bunServer = { requestIP: vi.fn(() => null), timeout: vi.fn() }
		const request = new Request('http://localhost/stream')

		adapter.use((_req: unknown, ctx: Context, next: () => void) => {
			ctx.req.raw = new Request(ctx.req.raw)
			next()
		})
		adapter.get('/stream', async (_req, ctx) => {
			await adapter.reply(ctx, new ReadableStream({ start: c => c.close() }))
		})

		const response = await adapter.hono.request(request, undefined, bunServer)
		await response.text()

		expect(bunServer.timeout).toHaveBeenCalledOnce()
		expect(bunServer.timeout.mock.calls[0]?.[0]).toBe(request)
	})

	test('keeps the Bun idle timeout when a streamed reply is replaced before it is sent', async () => {
		const adapter = createInitializedAdapter()
		const bunServer = { requestIP: vi.fn(() => null), timeout: vi.fn() }

		adapter.get('/replaced', async (_req, ctx) => {
			await adapter.reply(
				ctx,
				new ReadableStream({ start: c => c.enqueue('queued') })
			)
			await adapter.reply(ctx, 'replaced', 500)
		})

		const response = await adapter.hono.request('/replaced', {}, bunServer)

		await expect(response.text()).resolves.toBe('replaced')
		expect(bunServer.timeout).not.toHaveBeenCalled()
	})

	test('keeps the Bun idle timeout for a plain reply', async () => {
		const adapter = createInitializedAdapter()
		const bunServer = { requestIP: vi.fn(() => null), timeout: vi.fn() }

		adapter.get('/plain', async (_req, ctx) => {
			await adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/plain', {}, bunServer)

		await expect(response.json()).resolves.toEqual({ ok: true })
		expect(bunServer.timeout).not.toHaveBeenCalled()
	})
})

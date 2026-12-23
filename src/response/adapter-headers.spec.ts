import { EventEmitter } from 'node:events'
import { ForbiddenException, Logger } from '@nestjs/common'
import { type Context, Hono } from 'hono'
import { HonoAdapter } from '../hono-adapter'
import { restoreVary } from './adapter-headers'
import { mergeVary } from './vary'

interface HookResponse {
	removeHeader(name: string): unknown
	setHeader(name: string, value: string): unknown
}

const EXPIRES_COOKIES = [
	'a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/',
	'b=2; Expires=Thu, 22 Oct 2026 07:28:00 GMT; Path=/',
]

beforeEach(() => {
	vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
	vi.restoreAllMocks()
})

function createSecuredAdapter(reject?: (request: Context['req']) => boolean) {
	const adapter = new HonoAdapter()
	adapter.addSecurityHook((request, response: HookResponse) => {
		response.setHeader('X-Content-Type-Options', 'nosniff')
		response.setHeader('x-frame-options', 'SAMEORIGIN')
		response.setHeader('x-removed', 'yes')
		response.removeHeader('X-Removed')
		response.removeHeader('x-route-owned')
		if (reject?.(request)) return new ForbiddenException('rejected')
		return
	})
	return adapter
}

function expectSecurityHeaders(response: Response) {
	expect(response.headers.get('x-content-type-options')).toBe('nosniff')
	expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
	expect(response.headers.has('x-removed')).toBe(false)
}

/** Records reads and writes of `ctx.res` in order. */
function recordResponseAccess(ctx: Context) {
	const events: ('get' | 'set')[] = []
	const descriptor = Object.getOwnPropertyDescriptor(
		ctx,
		'res'
	) as PropertyDescriptor
	Object.defineProperty(ctx, 'res', {
		configurable: true,
		get() {
			events.push('get')
			return descriptor.get?.call(this)
		},
		set(value) {
			events.push('set')
			descriptor.set?.call(this, value)
		},
	})
	return events
}

describe('mergeVary', () => {
	test.each([
		[['Accept-Encoding', 'Origin'], 'Accept-Encoding, Origin'],
		[['Origin, origin', 'ORIGIN'], 'Origin'],
		[
			['Accept-Encoding,  Origin', 'origin, Cookie'],
			'Accept-Encoding, Origin, Cookie',
		],
		[[null, undefined, ''], ''],
		[['Origin', '*'], '*'],
	])('merges %j into %s', (values, expected) => {
		expect(mergeVary(...values)).toBe(expected)
	})
})

describe('adapter header buffer', () => {
	test('keeps security headers on mounted Hono sub-app text and JSON replies', async () => {
		const adapter = createSecuredAdapter()
		const subApp = new Hono()
		subApp.get('/text', ctx => ctx.text('mounted'))
		subApp.get('/json', ctx => ctx.json({ mounted: true }))
		adapter.hono.route('/mounted', subApp)

		for (const path of ['/mounted/text', '/mounted/json']) {
			const response = await adapter.hono.request(path)

			expect(response.status).toBe(200)
			expectSecurityHeaders(response)
		}
	})

	test('keeps security headers on native and immutable Hono handler replies', async () => {
		const adapter = createSecuredAdapter()
		adapter.hono.get('/native', () => new Response('native'))
		adapter.hono.get('/redirect', () =>
			Response.redirect('http://example.test/next', 302)
		)

		const native = await adapter.hono.request('/native')
		const redirect = await adapter.hono.request('/redirect')

		expectSecurityHeaders(native)
		await expect(native.text()).resolves.toBe('native')
		expectSecurityHeaders(redirect)
		expect(redirect.status).toBe(302)
		expect(redirect.headers.get('location')).toBe('http://example.test/next')
	})

	test('lets headers of a foreign reply win and merges Vary and cookies', async () => {
		const adapter = new HonoAdapter()
		adapter.addSecurityHook((_request, response: HookResponse) => {
			response.setHeader('x-frame-options', 'DENY')
			response.setHeader('vary', 'Origin')
			response.setHeader('set-cookie', 'hook=1; Path=/')
			return
		})
		adapter.get('/route', (_req, ctx) => {
			adapter.reply(
				ctx,
				new Response('route', {
					headers: [
						['x-frame-options', 'SAMEORIGIN'],
						['vary', 'Accept-Encoding'],
						['set-cookie', 'route=1; Path=/'],
					],
				})
			)
		})

		const response = await adapter.hono.request('/route')

		expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
		expect(response.headers.get('vary')).toBe('Accept-Encoding, Origin')
		expect(response.headers.getSetCookie()).toEqual([
			'route=1; Path=/',
			'hook=1; Path=/',
		])
	})

	test('keeps both cookie sets and Vary when headers were drained before a foreign reply', async () => {
		const adapter = createSecuredAdapter()
		adapter.get('/early', (_req, ctx) => {
			ctx.header('set-cookie', 'early=1; Path=/', { append: true })
			ctx.header('vary', 'Origin')
			adapter.reply(
				ctx,
				new Response('foreign', {
					headers: [
						['set-cookie', 'own=1; Path=/'],
						['set-cookie', 'own=2; Path=/'],
						['vary', 'Accept-Encoding, origin'],
					],
				})
			)
		})

		const response = await adapter.hono.request('/early')

		expectSecurityHeaders(response)
		expect(response.headers.getSetCookie()).toEqual([
			'early=1; Path=/',
			'own=1; Path=/',
			'own=2; Path=/',
		])
		expect(response.headers.get('vary')).toBe('Origin, Accept-Encoding')
		await expect(response.text()).resolves.toBe('foreign')
	})

	const FOREIGN_INIT = {
		headers: [
			['set-cookie', 'own=1; Path=/'],
			['vary', 'Accept-Encoding, origin'],
			['x-frame-options', 'DENY'],
		] as [string, string][],
	}

	function expectMergedForeignHeaders(response: Response) {
		expect(response.headers.get('x-content-type-options')).toBe('nosniff')
		expect(response.headers.get('x-frame-options')).toBe('DENY')
		expect(response.headers.has('x-removed')).toBe(false)
		expect(response.headers.get('x-early')).toBe('yes')
		expect(response.headers.getSetCookie()).toEqual([
			'early=1; Path=/',
			'own=1; Path=/',
		])
		expect(response.headers.get('vary')).toBe('Origin, Accept-Encoding')
	}

	test.each([
		['ctx.header()', false],
		['ctx.res', true],
	])('merges headers into a native Response of a raw Hono handler after an early %s touch', async (_touch, readResponse) => {
		const adapter = createSecuredAdapter()
		adapter.hono.get('/raw', ctx => {
			if (readResponse)
				expect(ctx.res.headers.get('x-frame-options')).toBe('SAMEORIGIN')
			ctx.header('set-cookie', 'early=1; Path=/', { append: true })
			ctx.header('vary', 'Origin')
			ctx.header('x-early', 'yes')
			return new Response('raw', FOREIGN_INIT)
		})

		const response = await adapter.hono.request('/raw')

		expectMergedForeignHeaders(response)
		await expect(response.text()).resolves.toBe('raw')
	})

	test('merges headers into an immutable Response of a raw Hono handler after an early touch', async () => {
		const adapter = createSecuredAdapter()
		adapter.hono.get('/redirect', ctx => {
			ctx.header('set-cookie', 'early=1; Path=/', { append: true })
			return Response.redirect('http://example.test/next', 302)
		})

		const response = await adapter.hono.request('/redirect')

		expect(response.status).toBe(302)
		expect(response.headers.get('location')).toBe('http://example.test/next')
		expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
		expect(response.headers.getSetCookie()).toEqual(['early=1; Path=/'])
	})

	test('keeps security headers on a native Response of a raw Hono onError when a hook throws', async () => {
		const adapter = new HonoAdapter()
		adapter.addSecurityHook((_request, response: HookResponse) => {
			response.setHeader('X-Content-Type-Options', 'nosniff')
			response.setHeader('x-frame-options', 'SAMEORIGIN')
			response.setHeader('set-cookie', 'early=1; Path=/')
			response.setHeader('vary', 'Origin')
			response.setHeader('x-early', 'yes')
			throw new Error('hook failed')
		})
		adapter.hono.onError(
			error => new Response(error.message, { ...FOREIGN_INIT, status: 500 })
		)
		adapter.get('/guarded', (_req, ctx) => {
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/guarded')

		expect(response.status).toBe(500)
		expectMergedForeignHeaders(response)
		await expect(response.text()).resolves.toBe('hook failed')
	})

	test('stores a response as it is after ctx.res = undefined', async () => {
		const adapter = createSecuredAdapter()
		adapter.hono.get('/replace', ctx => {
			ctx.header('x-early', 'yes')
			ctx.res = undefined
			ctx.res = new Response('replaced')
			return ctx.res
		})

		const response = await adapter.hono.request('/replace')

		expect(response.headers.has('x-early')).toBe(false)
		await expect(response.text()).resolves.toBe('replaced')
	})

	test.each([
		['nothing was set before', undefined],
		['a response was set before', () => new Response('replaced')],
	])('keeps the status of an empty reply after ctx.res = undefined when %s', async (_case, createPrevious) => {
		const adapter = createSecuredAdapter()
		adapter.get('/cleared', async (_req, ctx) => {
			if (createPrevious) ctx.res = createPrevious()
			ctx.res = undefined
			await adapter.reply(ctx, undefined, 202)
		})

		const response = await adapter.hono.request('/cleared')

		expect(response.status).toBe(202)
		await expect(response.text()).resolves.toBe('')
	})

	test.each([
		[
			'reply()',
			(adapter: HonoAdapter, ctx: Context) => adapter.reply(ctx, 'first'),
		],
		[
			'a streamed reply()',
			(adapter: HonoAdapter, ctx: Context) =>
				adapter.reply(ctx, new ReadableStream()),
		],
		[
			'redirect()',
			(adapter: HonoAdapter, ctx: Context) => adapter.redirect(ctx, 302, '/a'),
		],
	])('forgets a finalized %s on ctx.res = undefined', async (_case, send) => {
		const adapter = createSecuredAdapter()
		adapter.get('/cleared', async (_req, ctx) => {
			await send(adapter, ctx)
			ctx.res = undefined
			await adapter.reply(ctx, undefined, 202)
		})
		adapter.get('/header', async (_req, ctx) => {
			await send(adapter, ctx)
			ctx.res = undefined
			adapter.setHeader(ctx, 'x-after', 'yes')
			await adapter.reply(ctx, undefined, 202)
		})
		adapter.get('/replaced', async (_req, ctx) => {
			await send(adapter, ctx)
			ctx.res = undefined
			ctx.res = new Response('second', { status: 203 })
			await adapter.reply(ctx, undefined)
		})

		const cleared = await adapter.hono.request('/cleared')
		const header = await adapter.hono.request('/header')
		const replaced = await adapter.hono.request('/replaced')

		expect(cleared.status).toBe(202)
		await expect(cleared.text()).resolves.toBe('')
		expect(header.status).toBe(202)
		expect(header.headers.get('x-after')).toBe('yes')
		expect(replaced.status).toBe(203)
		await expect(replaced.text()).resolves.toBe('second')
	})

	test('never changes a shared Response returned with request headers', async () => {
		const shared = new Response(null, {
			headers: { vary: 'Accept-Encoding' },
			status: 204,
		})
		const before = [...shared.headers]
		const adapter = createSecuredAdapter()
		adapter.hono.get('/raw', () => shared)
		adapter.hono.get('/touched', ctx => {
			ctx.header('set-cookie', 'session=1; Path=/', { append: true })
			ctx.header('vary', 'Origin')
			return shared
		})
		adapter.get('/reply', (_req, ctx) => {
			adapter.setHeader(ctx, 'x-request', 'one')
			adapter.reply(ctx, shared)
		})

		for (const path of ['/raw', '/touched', '/reply', '/raw']) {
			const response = await adapter.hono.request(path)

			expect(response).not.toBe(shared)
			expect(response.status).toBe(204)
			expectSecurityHeaders(response)
		}
		expect([...shared.headers]).toEqual(before)
		expect(shared.headers.getSetCookie()).toEqual([])
	})

	test('merges buffered headers as defaults when middleware reads ctx.res after next()', async () => {
		const adapter = createSecuredAdapter()
		adapter.addSecurityHook((_request, response: HookResponse) => {
			response.setHeader('vary', 'Origin')
			response.setHeader('set-cookie', 'hook=1; Path=/')
			response.setHeader('x-frame-options', 'DENY')
			return
		})
		let read: Response | undefined
		adapter.hono.use(async (ctx, next) => {
			await next()
			read = ctx.res
		})
		adapter.hono.get('/text', ctx =>
			ctx.text('route', 200, {
				'set-cookie': 'route=1; Path=/',
				vary: 'Accept-Encoding',
				'x-frame-options': 'SAMEORIGIN',
			})
		)

		const response = await adapter.hono.request('/text')

		expect(read).toBe(response)
		expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN')
		expect(response.headers.get('x-content-type-options')).toBe('nosniff')
		expect(response.headers.get('vary')).toBe('Accept-Encoding, Origin')
		expect(response.headers.getSetCookie()).toEqual([
			'route=1; Path=/',
			'hook=1; Path=/',
		])
		await expect(response.text()).resolves.toBe('route')
	})

	test('drops buffered headers on ctx.res = undefined so the replacement does not get them', async () => {
		const adapter = createSecuredAdapter()
		adapter.hono.get('/replace', ctx => {
			ctx.res = undefined
			ctx.res = new Response('replaced')
			return ctx.res
		})

		const response = await adapter.hono.request('/replace')

		expect(response.headers.has('x-content-type-options')).toBe(false)
		expect(response.headers.has('x-frame-options')).toBe(false)
		await expect(response.text()).resolves.toBe('replaced')
	})

	test('lets a foreign reply header win over a buffered default next to a buffered Content-Type', async () => {
		const adapter = createSecuredAdapter()
		adapter.get('/typed', (_req, ctx) => {
			adapter.setHeader(ctx, 'Content-Type', 'text/html')
			adapter.reply(
				ctx,
				new Response('<p>foreign</p>', {
					headers: { 'x-frame-options': 'DENY' },
				})
			)
		})

		const response = await adapter.hono.request('/typed')

		expect(response.headers.get('x-frame-options')).toBe('DENY')
		expect(response.headers.get('x-content-type-options')).toBe('nosniff')
		await expect(response.text()).resolves.toBe('<p>foreign</p>')
	})

	test('keeps several buffered cookies with Expires apart on direct replies', async () => {
		const adapter = new HonoAdapter()
		adapter.get('/cookies', (_req, ctx) => {
			for (const cookie of EXPIRES_COOKIES)
				adapter.appendHeader(ctx, 'Set-Cookie', cookie)
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/cookies')

		expect(response.headers.getSetCookie()).toEqual(EXPIRES_COOKIES)
		expect(response.headers.get('content-type')).toBe('application/json')
		await expect(response.json()).resolves.toEqual({ ok: true })
	})

	test('keeps buffered security headers for the error reply when a direct reply throws', async () => {
		const adapter = createSecuredAdapter()
		let failure: unknown
		adapter.get('/no-content', (_req, ctx) => {
			try {
				adapter.reply(ctx, { ok: true }, 204)
			} catch (error) {
				failure = error
				adapter.reply(ctx, { statusCode: 500 }, 500)
			}
		})

		const response = await adapter.hono.request('/no-content')

		expect(failure).toBeInstanceOf(TypeError)
		expect(response.status).toBe(500)
		expectSecurityHeaders(response)
		await expect(response.json()).resolves.toEqual({ statusCode: 500 })
	})

	test('builds Node.js direct replies with buffered headers', async () => {
		const adapter = createSecuredAdapter()
		let reply: Response | undefined
		adapter.get('/text', (_req, ctx) => {
			adapter.reply(ctx, 'plain')
			reply = ctx.res
		})

		const response = await adapter.hono.request('/text', undefined, {
			incoming: {
				headers: {},
				httpVersionMajor: 1,
				socket: new EventEmitter(),
			},
		})

		expect(reply?.constructor).not.toBe(Response)
		expectSecurityHeaders(response)
		expect(response.headers.get('content-type')).toBe(
			'text/plain; charset=UTF-8'
		)
		await expect(response.text()).resolves.toBe('plain')
	})

	test('never resurrects a removed header and never removes a later one', async () => {
		const adapter = createSecuredAdapter()
		adapter.get('/route-owned', (_req, ctx) => {
			adapter.setHeader(ctx, 'x-route-owned', 'route')
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/route-owned')

		expectSecurityHeaders(response)
		expect(response.headers.get('x-route-owned')).toBe('route')
	})

	test('lets ctx.header() override a header set earlier through the adapter', async () => {
		const adapter = createSecuredAdapter()
		adapter.get('/override', (_req, ctx) => {
			adapter.setHeader(ctx, 'x-decorated', 'decorator')
			ctx.header('x-decorated', 'handler')
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/override')

		expectSecurityHeaders(response)
		expect(response.headers.get('x-decorated')).toBe('handler')
	})

	test('shows buffered headers to adapter.getHeader()', async () => {
		const adapter = createSecuredAdapter()
		let seen: string | null = null
		adapter.get('/read', (_req, ctx) => {
			seen = adapter.getHeader(ctx, 'x-frame-options')
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/read')

		expect(seen).toBe('SAMEORIGIN')
		expectSecurityHeaders(response)
	})

	test('keeps security headers for a raw Hono onError when a hook rejects', async () => {
		const adapter = createSecuredAdapter(
			request => request.header('x-reject') === 'yes'
		)
		adapter.hono.onError((error, ctx) => ctx.text(error.message, 403))
		adapter.get('/guarded', (_req, ctx) => {
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/guarded', {
			headers: { 'x-reject': 'yes' },
		})

		expect(response.status).toBe(403)
		expectSecurityHeaders(response)
		await expect(response.text()).resolves.toBe('rejected')
	})

	test('keeps security headers on the shutdown 503', async () => {
		const adapter = createSecuredAdapter()
		adapter.initHttpServer({ return503OnClosing: true } as never)
		adapter.prepareClose()

		const response = await adapter.hono.request('/anything', {
			method: 'POST',
		})

		expect(response.status).toBe(503)
		expect(response.headers.get('connection')).toBe('close')
		expectSecurityHeaders(response)
	})
})

describe('headers written after the response was finalized', () => {
	test('never change a shared Response of a raw Hono handler', async () => {
		const shared = new Response(null, { status: 204 })
		const adapter = new HonoAdapter()
		let request = 0
		adapter.hono.use('*', async (ctx, next) => {
			request += 1
			await next()
			adapter.setHeader(ctx, `x-request-${request}`, 'yes')
			adapter.appendHeader(ctx, 'set-cookie', `request=${request}`)
			adapter.appendHeader(ctx, 'set-cookie', 'second=1')
		})
		adapter.hono.get('/shared', () => shared)

		const first = await adapter.hono.request('/shared')
		const second = await adapter.hono.request('/shared')

		expect(first.status).toBe(204)
		expect(first.headers.get('x-request-1')).toBe('yes')
		expect(second.headers.has('x-request-1')).toBe(false)
		expect(second.headers.get('x-request-2')).toBe('yes')
		expect(second.headers.getSetCookie()).toEqual(['request=2', 'second=1'])
		expect([...shared.headers]).toEqual([])
	})

	test('are added to an immutable Response.redirect()', async () => {
		const adapter = new HonoAdapter()
		adapter.hono.use('*', async (ctx, next) => {
			await next()
			adapter.setHeader(ctx, 'x-late', 'set')
			adapter.appendHeader(ctx, 'x-late', 'appended')
		})
		adapter.hono.get('/redirect', () =>
			Response.redirect('http://example.test/next', 302)
		)

		const response = await adapter.hono.request('/redirect')

		expect(response.status).toBe(302)
		expect(response.headers.get('location')).toBe('http://example.test/next')
		expect(response.headers.get('x-late')).toBe('set, appended')
	})

	test.each([
		[
			'locked',
			(response: Response) => {
				response.body?.getReader()
			},
		],
		['used', (response: Response) => response.text()],
	])('are ignored once the body is %s', async (_state, consume) => {
		const adapter = new HonoAdapter()
		let late: Context | undefined
		adapter.get('/stream', (_req, ctx) => {
			late = ctx
			adapter.reply(ctx, new Blob(['streamed']).stream())
		})
		const response = await adapter.hono.request('/stream')
		await consume(response)
		const ctx = late as Context

		expect(() => {
			adapter.setHeader(ctx, 'x-late', 'yes')
			adapter.appendHeader(ctx, 'x-late', 'again')
		}).not.toThrow()
		expect(ctx.res).toBe(response)
		expect(response.headers.has('x-late')).toBe(false)
	})

	test('reach the reply of the route that writes them after reply()', async () => {
		const cancel = vi.fn()
		const adapter = new HonoAdapter()
		adapter.get('/late', (_req, ctx) => {
			const body = new ReadableStream({
				cancel,
				start(controller) {
					controller.enqueue(new TextEncoder().encode('streamed'))
					controller.close()
				},
			})
			adapter.reply(ctx, body)
			adapter.setHeader(ctx, 'x-late', 'yes')
		})

		const response = await adapter.hono.request('/late')

		expect(response.headers.get('x-late')).toBe('yes')
		await expect(response.text()).resolves.toBe('streamed')
		expect(cancel).not.toHaveBeenCalled()
	})
})

describe('invalid headers written through the adapter', () => {
	test.each([
		['x-name', 'zażółć'],
		['x-name', 'a\r\nx-injected: 1'],
		['x-name', 'a\u0001b'],
		['x name', 'value'],
	])('throw where %j: %j is written', async (name, value) => {
		const adapter = createSecuredAdapter()
		const errors: unknown[] = []
		adapter.get('/invalid', (_req, ctx) => {
			for (const write of ['setHeader', 'appendHeader'] as const)
				try {
					adapter[write](ctx, name, value)
				} catch (error) {
					errors.push(error)
				}
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/invalid')

		expect(errors).toEqual([expect.any(TypeError), expect.any(TypeError)])
		expect(response.status).toBe(200)
		expectSecurityHeaders(response)
	})
})

describe('bodies of responses replaced through ctx.res', () => {
	/** An adapter with a streaming Nest route behind `middleware`. */
	async function requestStream(
		middleware: (ctx: Context, body: ReadableStream | null) => void
	) {
		const cancel = vi.fn()
		const socket = new EventEmitter()
		const listeners: number[] = []
		const adapter = new HonoAdapter()
		adapter.hono.use('*', async (ctx, next) => {
			await next()
			listeners.push(socket.listenerCount('close'))
			middleware(ctx, ctx.res.body)
			listeners.push(socket.listenerCount('close'))
		})
		adapter.get('/stream', (_req, ctx) => {
			adapter.reply(ctx, new ReadableStream({ cancel }))
		})
		const response = await adapter.hono.request('/stream', undefined, {
			incoming: Object.assign(new EventEmitter(), {
				headers: {},
				httpVersionMajor: 1,
				socket,
			}),
			outgoing: new EventEmitter(),
		})
		return { cancel, listeners, response }
	}

	test.each([
		[
			'assigned over it',
			(ctx: Context) => {
				ctx.res = new Response('replaced')
			},
		],
		[
			'assigned after ctx.res = undefined',
			(ctx: Context) => {
				ctx.res = undefined
				ctx.res = undefined
				ctx.res = new Response('replaced')
			},
		],
	])('are cancelled when a response is %s', async (_case, middleware) => {
		const { cancel, listeners, response } = await requestStream(middleware)

		expect(cancel).toHaveBeenCalledOnce()
		expect(listeners).toEqual([1, 0])
		await expect(response.text()).resolves.toBe('replaced')
	})

	test.each([
		['an empty reply', () => undefined],
		[
			'an empty reply after setHeader()',
			(adapter: HonoAdapter, ctx: Context) =>
				adapter.setHeader(ctx, 'x-after', 'yes'),
		],
	])('are cancelled by %s after ctx.res = undefined', async (_case, prepare) => {
		const cancel = vi.fn()
		const adapter = new HonoAdapter()
		adapter.get('/stream', async (_req, ctx) => {
			await adapter.reply(ctx, new ReadableStream({ cancel }))
			ctx.res = undefined
			prepare(adapter, ctx)
			await adapter.reply(ctx, undefined, 202)
		})

		const response = await adapter.hono.request('/stream')

		expect(response.status).toBe(202)
		expect(cancel).toHaveBeenCalledOnce()
	})

	test('are cancelled when Vary is restored on the empty response after a reset', async () => {
		const { cancel, listeners } = await requestStream(ctx => {
			ctx.res = undefined
			restoreVary(ctx, 'Origin')
		})

		expect(cancel).toHaveBeenCalledOnce()
		expect(listeners).toEqual([1, 0])
	})

	test('stay readable through a finalized reply whose Vary was restored', async () => {
		const cancel = vi.fn()
		const adapter = new HonoAdapter()
		let restored: Response | undefined
		adapter.get('/stream', async (_req, ctx) => {
			await adapter.reply(
				ctx,
				new ReadableStream({
					cancel,
					start(controller) {
						controller.enqueue('streamed')
						controller.close()
					},
				})
			)
			restoreVary(ctx, 'Origin')
			restored = ctx.res
			await adapter.reply(ctx, undefined)
		})

		const response = await adapter.hono.request('/stream')

		expect(response).toBe(restored)
		expect(response.headers.get('vary')).toBe('Origin')
		await expect(response.text()).resolves.toBe('streamed')
		expect(cancel).not.toHaveBeenCalled()
	})

	test.each([
		[
			'the same body',
			(ctx: Context, body: ReadableStream | null) => {
				ctx.res = new Response(body, { headers: { 'x-copy': 'yes' } })
			},
		],
		[
			'the same body after ctx.res = undefined',
			(ctx: Context, body: ReadableStream | null) => {
				ctx.res = undefined
				ctx.res = new Response(body)
			},
		],
		[
			'a body piped from it',
			(ctx: Context, body: ReadableStream | null) => {
				ctx.res = new Response(body?.pipeThrough(new TransformStream()))
			},
		],
		[
			'nothing but new headers',
			(ctx: Context) => {
				ctx.header('x-copy', 'yes')
			},
		],
	])('are kept when the new response has %s', async (_case, middleware) => {
		const { cancel, listeners } = await requestStream(middleware)

		expect(cancel).not.toHaveBeenCalled()
		expect(listeners).toEqual([1, 1])
	})
})

describe('Vary required by static CORS', () => {
	const NODE_ENV = {
		incoming: {
			headers: { origin: 'https://example.com' },
			httpVersionMajor: 1,
			socket: new EventEmitter(),
		},
	}

	test.each([
		['a native', undefined],
		['a Node.js', NODE_ENV],
	])('survives ctx.header() after %s direct reply took the buffer', async (_kind, env) => {
		const adapter = new HonoAdapter()
		adapter.enableCors({ origin: 'https://example.com' })
		adapter.get('/late-vary', (_req, ctx) => {
			adapter.reply(ctx, { ok: true })
			ctx.header('Vary', 'Accept-Encoding')
		})

		const response = await adapter.hono.request(
			'/late-vary',
			{ headers: { origin: 'https://example.com' } },
			env
		)

		expect(response.headers.get('vary')).toBe('Accept-Encoding, Origin')
		expect(response.headers.get('access-control-allow-origin')).toBe(
			'https://example.com'
		)
		await expect(response.json()).resolves.toEqual({ ok: true })
	})

	test.each([
		['one cookie', ['a=1']],
		['several cookies', ['a=1', 'b=2']],
	])('leaves the headers of a Node.js direct reply with %s unconverted', async (_kind, cookies) => {
		const adapter = new HonoAdapter()
		adapter.enableCors({ origin: 'https://example.com' })
		adapter.get('/direct', (_req, ctx) => {
			for (const cookie of cookies)
				adapter.appendHeader(ctx, 'set-cookie', cookie)
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/direct', undefined, NODE_ENV)
		const cacheKey = Object.getOwnPropertySymbols(response).find(
			symbol => symbol.description === 'cache'
		) as symbol
		const cache = (response as Response & Record<symbol, unknown[]>)[cacheKey]

		expect(cache).toBeDefined()
		expect(cache?.[2]).not.toBeInstanceOf(Headers)
		expect(response.headers.get('vary')).toBe('Origin')
	})
})

describe('reply() for error bodies', () => {
	test.each([
		400, 401, 403, 404, 413, 500,
	])('does not warn or create ctx.res for a %i body without an explicit Content-Type', async status => {
		const warnSpy = vi
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined)
		const adapter = createSecuredAdapter()
		let events: string[] = []
		adapter.get('/error', (_req, ctx) => {
			events = recordResponseAccess(ctx)
			adapter.reply(ctx, { message: 'nope', statusCode: status }, status)
		})

		const response = await adapter.hono.request('/error')

		expect(warnSpy).not.toHaveBeenCalled()
		expect(events[0]).toBe('set')
		expect(response.status).toBe(status)
		expect(response.headers.get('content-type')).toBe('application/json')
		expectSecurityHeaders(response)
	})

	test('warns and switches to JSON for an explicit non-JSON Content-Type set through the adapter', async () => {
		const warnSpy = vi
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined)
		const adapter = createSecuredAdapter()
		adapter.get('/html-error', (_req, ctx) => {
			adapter.setHeader(ctx, 'Content-Type', 'text/html')
			adapter.reply(ctx, { message: 'nope', statusCode: 400 }, 400)
		})

		const response = await adapter.hono.request('/html-error')

		expect(warnSpy).toHaveBeenCalledOnce()
		expect(response.headers.get('content-type')).toBe('application/json')
		expectSecurityHeaders(response)
		await expect(response.json()).resolves.toEqual({
			message: 'nope',
			statusCode: 400,
		})
	})

	test.each([
		['the reply status', 400, undefined],
		['an earlier status()', undefined, 422],
	])('warns and switches to JSON for a custom error body without statusCode under %s', async (_case, replyStatus, earlierStatus) => {
		const warnSpy = vi
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined)
		const adapter = createSecuredAdapter()
		adapter.get('/custom-error', (_req, ctx) => {
			adapter.setHeader(ctx, 'Content-Type', 'text/html')
			if (earlierStatus) adapter.status(ctx, earlierStatus)
			adapter.reply(ctx, { error: 'invalid' }, replyStatus)
		})

		const response = await adapter.hono.request('/custom-error')

		expect(warnSpy).toHaveBeenCalledOnce()
		expect(response.status).toBe(replyStatus ?? earlierStatus)
		expect(response.headers.get('content-type')).toBe('application/json')
		await expect(response.json()).resolves.toEqual({ error: 'invalid' })
	})

	test('does not warn for a successful reply whose body carries an error statusCode', async () => {
		const warnSpy = vi
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined)
		const adapter = createSecuredAdapter()
		adapter.get('/report', (_req, ctx) => {
			adapter.setHeader(ctx, 'Content-Type', 'text/html')
			adapter.reply(ctx, { statusCode: 500 }, 200)
		})

		const response = await adapter.hono.request('/report')

		expect(warnSpy).not.toHaveBeenCalled()
		expect(response.headers.get('content-type')).toBe('text/html')
	})
})

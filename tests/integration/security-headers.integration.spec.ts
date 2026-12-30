import 'reflect-metadata'
import {
	BadRequestException,
	Controller,
	Get,
	Header,
	Logger,
	Module,
	type NestApplicationOptions,
	Res,
} from '@nestjs/common'
import { NestFactory } from '@nestjs/core'
import { RouterResponseController } from '@nestjs/core/router/router-response-controller'
import { type Context, Hono } from 'hono'
import { HonoAdapter } from '../../src'

interface HookResponse {
	removeHeader(name: string): unknown
	setHeader(name: string, value: string): unknown
}

const EXPIRES_COOKIES = [
	'a=1; Expires=Wed, 21 Oct 2026 07:28:00 GMT; Path=/',
	'b=2; Expires=Thu, 22 Oct 2026 07:28:00 GMT; Path=/',
]

// Nest 12 sends a returned `Response` through its `stream()`, which copies
// the response's headers with `setHeader()`, so they replace the ones set
// before (its `Vary` wins). Nest 11 hands it to `reply()`, where the adapter
// merges the context's `Vary` tokens into it.
const nestStreamsWebResponses =
	typeof (RouterResponseController.prototype as { stream?: unknown }).stream ===
	'function'

let currentAdapter: HonoAdapter | undefined

@Controller('secure')
class SecureController {
	@Get('json')
	json() {
		return { ok: true }
	}

	@Get('text')
	text() {
		return 'plain'
	}

	@Get('cookies')
	cookies(@Res({ passthrough: true }) ctx: Context) {
		for (const cookie of EXPIRES_COOKIES)
			currentAdapter?.appendHeader(ctx, 'set-cookie', cookie)
		return { ok: true }
	}

	@Get('native')
	native() {
		return new Response('native')
	}

	@Get('redirect')
	redirect() {
		return Response.redirect('http://example.test/next', 302)
	}

	@Get('early')
	early(@Res({ passthrough: true }) ctx: Context) {
		ctx.header('set-cookie', 'early=1; Path=/', { append: true })
		ctx.header('vary', 'Origin')
		return new Response('foreign', {
			headers: [
				['set-cookie', 'own=1; Path=/'],
				['vary', 'Accept-Encoding'],
			],
		})
	}

	@Get('override')
	@Header('x-decorated', 'decorator')
	override(@Res({ passthrough: true }) ctx: Context) {
		ctx.header('x-decorated', 'handler')
		return { ok: true }
	}

	@Get('invalid-header')
	invalidHeader(@Res({ passthrough: true }) ctx: Context) {
		currentAdapter?.setHeader(ctx, 'x-name', 'zażółć')
		return { ok: true }
	}

	@Get('bad')
	bad() {
		throw new BadRequestException('bad')
	}

	@Get('boom')
	boom() {
		throw new Error('boom')
	}

	@Get('html-error')
	@Header('Content-Type', 'text/html')
	htmlError() {
		throw new BadRequestException('html')
	}
}

@Module({ controllers: [SecureController] })
class SecureModule {}

async function startSecuredApp() {
	const adapter = new HonoAdapter()
	adapter.addSecurityHook((request, response: HookResponse) => {
		response.setHeader('x-content-type-options', 'nosniff')
		response.setHeader('x-frame-options', 'SAMEORIGIN')
		response.setHeader('x-removed', 'yes')
		response.removeHeader('x-removed')
		if (request.header('x-reject') === 'yes')
			return new BadRequestException('rejected')
		return
	})
	const app = await NestFactory.create(SecureModule, adapter, {
		logger: false,
		return503OnClosing: true,
	} as NestApplicationOptions)
	currentAdapter = adapter
	await app.init()
	const subApp = new Hono()
	subApp.get('/text', ctx => ctx.text('mounted'))
	subApp.get('/json', ctx => ctx.json({ mounted: true }))
	adapter.hono.route('/mounted', subApp)
	adapter.hono.get('/hono/native', () => new Response('hono native'))
	adapter.hono.get('/hono/redirect', () =>
		Response.redirect('http://example.test/hono', 301)
	)
	await app.listen(0, '127.0.0.1')
	return { adapter, app, baseUrl: await app.getUrl() }
}

function expectSecurityHeaders(response: Response, path: string) {
	expect(response.headers.get('x-content-type-options'), path).toBe('nosniff')
	expect(response.headers.get('x-frame-options'), path).toBe('SAMEORIGIN')
	expect(response.headers.has('x-removed'), path).toBe(false)
}

describe('security headers over HTTP', () => {
	let started: Awaited<ReturnType<typeof startSecuredApp>>

	beforeAll(async () => {
		started = await startSecuredApp()
	})

	afterAll(async () => {
		await started.app.close()
	})

	afterEach(() => {
		vi.restoreAllMocks()
	})

	const fetchPath = (path: string, init?: RequestInit) =>
		fetch(`${started.baseUrl}${path}`, { redirect: 'manual', ...init })

	test.each([
		['/secure/json', 200],
		['/secure/text', 200],
		['/secure/native', 200],
		['/secure/redirect', 302],
		['/mounted/text', 200],
		['/mounted/json', 200],
		['/hono/native', 200],
		['/hono/redirect', 301],
		['/missing', 404],
		['/secure/bad', 400],
		['/secure/boom', 500],
	])('keeps security headers on %s', async (path, status) => {
		const response = await fetchPath(path)

		expect(response.status).toBe(status)
		expectSecurityHeaders(response, path)
		await response.arrayBuffer()
	})

	test('keeps security headers on a request a security hook rejects', async () => {
		const response = await fetchPath('/secure/json', {
			headers: { 'x-reject': 'yes' },
		})

		expect(response.status).toBe(400)
		expectSecurityHeaders(response, '/secure/json')
		await expect(response.json()).resolves.toMatchObject({
			message: 'rejected',
		})
	})

	test('answers an invalid header value through the exception filter, with security headers', async () => {
		const response = await fetchPath('/secure/invalid-header')

		expect(response.status).toBe(500)
		expectSecurityHeaders(response, '/secure/invalid-header')
		await expect(response.json()).resolves.toMatchObject({ statusCode: 500 })
	})

	test('keeps both cookie sets and Vary when headers were drained before a foreign reply', async () => {
		const response = await fetchPath('/secure/early')

		expectSecurityHeaders(response, '/secure/early')
		expect(response.headers.getSetCookie()).toEqual([
			'early=1; Path=/',
			'own=1; Path=/',
		])
		expect(response.headers.get('vary')).toBe(
			nestStreamsWebResponses ? 'Accept-Encoding' : 'Origin, Accept-Encoding'
		)
		await expect(response.text()).resolves.toBe('foreign')
	})

	test('keeps several cookies with Expires apart', async () => {
		const response = await fetchPath('/secure/cookies')

		expect(response.headers.getSetCookie()).toEqual(EXPIRES_COOKIES)
		expectSecurityHeaders(response, '/secure/cookies')
		await expect(response.json()).resolves.toEqual({ ok: true })
	})

	test('lets ctx.header() in a handler override @Header()', async () => {
		const response = await fetchPath('/secure/override')

		expect(response.headers.get('x-decorated')).toBe('handler')
		expectSecurityHeaders(response, '/secure/override')
		await response.arrayBuffer()
	})

	test('warns only for an error body under an explicit non-JSON Content-Type', async () => {
		const warnSpy = vi
			.spyOn(Logger.prototype, 'warn')
			.mockImplementation(() => undefined)

		for (const path of ['/missing', '/secure/bad', '/secure/boom'])
			await (await fetchPath(path)).arrayBuffer()
		expect(warnSpy).not.toHaveBeenCalled()

		const html = await fetchPath('/secure/html-error')
		expect(warnSpy).toHaveBeenCalledOnce()
		expect(html.status).toBe(400)
		expect(html.headers.get('content-type')).toBe('application/json')
		await expect(html.json()).resolves.toMatchObject({ statusCode: 400 })
	})
})

describe('headers written through the adapter over HTTP', () => {
	const shared = new Response(null, { status: 204 })
	let baseUrl: string
	let app: Awaited<ReturnType<typeof startSecuredApp>>['app']

	beforeAll(async () => {
		const adapter = new HonoAdapter()
		adapter.addSecurityHook((request, response: HookResponse) => {
			// Buffered headers would already copy a raw handler's response.
			if (request.path.startsWith('/late')) return
			response.setHeader('x-content-type-options', 'nosniff')
			response.setHeader('x-frame-options', 'SAMEORIGIN')
			return
		})
		adapter.hono.use('/late/*', async (ctx, next) => {
			await next()
			adapter.setHeader(ctx, `x-late-${ctx.req.query('id')}`, 'yes')
			adapter.appendHeader(ctx, 'x-late', 'yes')
		})
		adapter.hono.get('/late/shared', () => shared)
		adapter.hono.get('/late/redirect', () =>
			Response.redirect('http://example.test/late', 302)
		)
		app = await NestFactory.create(SecureModule, adapter, { logger: false })
		app.enableCors({ origin: 'http://client.test' })
		currentAdapter = adapter
		await app.listen(0, '127.0.0.1')
		baseUrl = await app.getUrl()
	})

	afterAll(async () => {
		await app.close()
	})

	const fetchPath = (path: string) =>
		fetch(`${baseUrl}${path}`, {
			headers: { origin: 'http://client.test' },
			redirect: 'manual',
		})

	test('an invalid value reaches the exception filter, whose reply keeps security headers and CORS', async () => {
		const response = await fetchPath('/secure/invalid-header')

		expect(response.status).toBe(500)
		expectSecurityHeaders(response, '/secure/invalid-header')
		expect(response.headers.get('access-control-allow-origin')).toBe(
			'http://client.test'
		)
		await expect(response.json()).resolves.toEqual({
			message: 'Internal server error',
			statusCode: 500,
		})
	})

	test('late headers do not leak through a shared Response', async () => {
		const first = await fetchPath('/late/shared?id=1')
		const second = await fetchPath('/late/shared?id=2')

		expect(first.status).toBe(204)
		expect(first.headers.get('x-late-1')).toBe('yes')
		expect(second.status).toBe(204)
		expect(second.headers.get('x-late-2')).toBe('yes')
		expect(second.headers.has('x-late-1')).toBe(false)
		expect(second.headers.get('x-late')).toBe('yes')
	})

	test('late headers are added to Response.redirect()', async () => {
		const response = await fetchPath('/late/redirect?id=1')

		expect(response.status).toBe(302)
		expect(response.headers.get('location')).toBe('http://example.test/late')
		expect(response.headers.get('x-late-1')).toBe('yes')
		expect(response.headers.get('x-late')).toBe('yes')
	})
})

describe('security headers during shutdown over HTTP', () => {
	test('keeps security headers on the return503OnClosing 503', async () => {
		const { adapter, app, baseUrl } = await startSecuredApp()
		try {
			adapter.prepareClose()
			const response = await fetch(`${baseUrl}/secure/json`)

			expect(response.status).toBe(503)
			expect(response.headers.get('connection')).toBe('close')
			expectSecurityHeaders(response, '/secure/json')
			await response.arrayBuffer()
		} finally {
			await app.close()
		}
	})
})

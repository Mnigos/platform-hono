import { Logger } from '@nestjs/common'
import type {
	CorsOptions,
	CustomOrigin,
} from '@nestjs/common/interfaces/external/cors-options.interface'
import { HonoAdapter } from '../hono-adapter'
import type { NestCorsOptions } from './cors'

const ORIGIN = 'https://allowed.test'

beforeEach(() => {
	vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
	vi.restoreAllMocks()
})

function denyingCallback(): CustomOrigin {
	return (_origin, callback) => callback(null, false)
}

/**
 * An adapter whose earlier middleware and routes vary on `Accept-Encoding`,
 * with CORS enabled after it.
 */
function createAdapter(options: NestCorsOptions) {
	const adapter = new HonoAdapter()
	adapter.hono.use(async (ctx, next) => {
		ctx.header('Vary', 'Accept-Encoding')
		await next()
	})
	adapter.enableCors(options)
	adapter.initHttpServer({})
	adapter.get('/resource', (_req, ctx) => {
		ctx.header('vary', 'Accept-Encoding, origin')
		adapter.reply(ctx, { ok: true })
	})
	adapter.options('/resource', (_req, ctx) => {
		adapter.reply(ctx, undefined, 204)
	})
	return adapter
}

function preflight(adapter: HonoAdapter, path = '/resource') {
	return adapter.hono.request(path, {
		headers: {
			'access-control-request-headers': 'x-token',
			'access-control-request-method': 'POST',
			origin: ORIGIN,
		},
		method: 'OPTIONS',
	})
}

function get(adapter: HonoAdapter) {
	return adapter.hono.request('/resource', { headers: { origin: ORIGIN } })
}

describe('CORS Vary', () => {
	test.each<[string, CorsOptions]>([
		['a static origin', { origin: ORIGIN }],
		['origin: true', { origin: true }],
		['an origin callback', { origin: (_o, callback) => callback(null, true) }],
	])('keeps earlier Vary tokens on the preflight with %s', async (_case, options) => {
		const response = await preflight(createAdapter(options))

		expect(response.status).toBe(204)
		expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
		expect(response.headers.get('vary')).toBe(
			'Accept-Encoding, Origin, Access-Control-Request-Headers'
		)
	})

	test('keeps optionsSuccessStatus with the merged Vary', async () => {
		const response = await preflight(
			createAdapter({ optionsSuccessStatus: 200, origin: ORIGIN })
		)

		expect(response.status).toBe(200)
		expect(response.headers.get('vary')).toBe(
			'Accept-Encoding, Origin, Access-Control-Request-Headers'
		)
	})

	test('merges Vary on a continued preflight', async () => {
		const response = await preflight(
			createAdapter({ origin: ORIGIN, preflightContinue: true })
		)

		expect(response.status).toBe(204)
		expect(response.headers.get('vary')).toBe(
			'Accept-Encoding, Origin, Access-Control-Request-Headers'
		)
	})

	test.each([
		['ctx.header()', false],
		['a native Response', true],
	])('keeps preflight Vary tokens when a continued OPTIONS handler sets Vary through %s', async (_case, native) => {
		const adapter = new HonoAdapter()
		adapter.enableCors({ origin: ORIGIN, preflightContinue: true })
		adapter.initHttpServer({})
		adapter.options('/continued', (_req, ctx) => {
			if (native) {
				adapter.reply(
					ctx,
					Response.redirect('http://example.test/elsewhere', 302)
				)
				return
			}
			ctx.header('Vary', 'Accept-Encoding')
			adapter.reply(ctx, undefined, 204)
		})

		const response = await preflight(adapter, '/continued')

		expect(response.headers.get('vary')).toBe(
			native
				? 'Origin, Access-Control-Request-Headers'
				: 'Accept-Encoding, Origin, Access-Control-Request-Headers'
		)
	})

	test('keeps an earlier Vary token when a continued OPTIONS handler sets its own Vary', async () => {
		const adapter = new HonoAdapter()
		adapter.hono.use(async (ctx, next) => {
			ctx.header('Vary', 'Cookie')
			await next()
		})
		adapter.enableCors({ origin: ORIGIN, preflightContinue: true })
		adapter.initHttpServer({})
		adapter.options('/continued', (_req, ctx) => {
			ctx.header('Vary', 'Accept-Encoding')
			adapter.reply(ctx, undefined, 204)
		})

		const response = await preflight(adapter, '/continued')

		expect(response.headers.get('vary')).toBe(
			'Accept-Encoding, Cookie, Origin, Access-Control-Request-Headers'
		)
	})

	test('adds Origin once to a response that already varies on it', async () => {
		const response = await get(createAdapter({ origin: ORIGIN }))

		expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
		expect(response.headers.get('vary')).toBe('Accept-Encoding, origin')
	})

	test.each<[string, NestCorsOptions]>([
		['an origin callback', { origin: denyingCallback() }],
		['a delegate', (_request, callback) => callback(null, { origin: false })],
	])('varies on Origin when %s denies the origin', async (_case, options) => {
		const adapter = createAdapter(options)

		const response = await adapter.hono.request('/resource', {
			headers: { origin: 'https://denied.test' },
		})
		const denied = await preflight(adapter)

		expect(response.headers.has('access-control-allow-origin')).toBe(false)
		expect(response.headers.get('vary')).toBe('Accept-Encoding, origin')
		expect(denied.headers.has('access-control-allow-origin')).toBe(false)
		expect(denied.headers.get('vary')).toBe('Accept-Encoding, Origin')
	})

	test('varies on Origin when an origin callback allows every origin', async () => {
		const adapter = new HonoAdapter()
		adapter.enableCors({ origin: (_origin, callback) => callback(null, '*') })
		adapter.initHttpServer({})
		adapter.get('/plain', (_req, ctx) => {
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/plain', {
			headers: { origin: ORIGIN },
		})

		expect(response.headers.get('access-control-allow-origin')).toBe('*')
		expect(response.headers.get('vary')).toBe('Origin')
	})

	test.each<[string, CorsOptions]>([
		['a constant origin: false', { origin: false }],
		['the default wildcard origin', {}],
	])('adds no Vary: Origin for %s', async (_case, options) => {
		const adapter = new HonoAdapter()
		adapter.enableCors(options)
		adapter.initHttpServer({})
		adapter.get('/plain', (_req, ctx) => {
			adapter.reply(ctx, { ok: true })
		})

		const response = await adapter.hono.request('/plain', {
			headers: { origin: ORIGIN },
		})

		expect(response.headers.has('vary')).toBe(false)
	})
})

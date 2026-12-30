import { Logger } from '@nestjs/common'
import type {
	CorsOptions,
	CustomOrigin,
} from '@nestjs/common/interfaces/external/cors-options.interface'
import { HonoAdapter } from '../hono-adapter'
import type { NestCorsOptions } from './cors'

const ORIGIN = 'https://allowed.test'
const TENANT_ORIGIN = /\.tenant\.test$/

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

const PREFLIGHT_VARY = 'Origin, Access-Control-Request-Headers'

describe('CORS Vary', () => {
	// Static CORS runs in the request layer, ahead of the earlier middleware,
	// so its preflight answer never sees that middleware's Vary.
	test.each<[string, CorsOptions, string]>([
		['a static origin', { origin: ORIGIN }, PREFLIGHT_VARY],
		['origin: true', { origin: true }, PREFLIGHT_VARY],
		[
			'an origin callback',
			{ origin: (_o, callback) => callback(null, true) },
			`Accept-Encoding, ${PREFLIGHT_VARY}`,
		],
	])('merges Vary tokens on the preflight with %s', async (_case, options, vary) => {
		const response = await preflight(createAdapter(options))

		expect(response.status).toBe(204)
		expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
		expect(response.headers.get('vary')).toBe(vary)
	})

	test('keeps optionsSuccessStatus with the merged Vary', async () => {
		const response = await preflight(
			createAdapter({ optionsSuccessStatus: 200, origin: ORIGIN })
		)

		expect(response.status).toBe(200)
		expect(response.headers.get('vary')).toBe(PREFLIGHT_VARY)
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

	// Dynamic CORS runs after the earlier middleware and records its Vary;
	// static CORS runs first, so the handler replaces the middleware's Vary
	// and only the CORS tokens are added back.
	test.each<[string, CorsOptions, string]>([
		[
			'dynamic',
			{
				origin: (_o, callback) => callback(null, ORIGIN),
				preflightContinue: true,
			},
			`Accept-Encoding, Cookie, ${PREFLIGHT_VARY}`,
		],
		[
			'static',
			{ origin: ORIGIN, preflightContinue: true },
			`Accept-Encoding, ${PREFLIGHT_VARY}`,
		],
	])('keeps the CORS Vary tokens when a continued OPTIONS handler sets its own Vary with %s CORS', async (_case, options, vary) => {
		const adapter = new HonoAdapter()
		adapter.hono.use(async (ctx, next) => {
			ctx.header('Vary', 'Cookie')
			await next()
		})
		adapter.enableCors(options)
		adapter.initHttpServer({})
		adapter.options('/continued', (_req, ctx) => {
			ctx.header('Vary', 'Accept-Encoding')
			adapter.reply(ctx, undefined, 204)
		})

		const response = await preflight(adapter, '/continued')

		expect(response.headers.get('vary')).toBe(vary)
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

describe('a static origin array', () => {
	const requestWithOrigin = (adapter: HonoAdapter, origin: string) =>
		adapter.hono.request('/plain', { headers: { origin } })

	test('allows origins added after enableCors() and denies removed ones', async () => {
		const origins: (string | RegExp)[] = [ORIGIN]
		const adapter = new HonoAdapter()
		adapter.enableCors({ origin: origins })
		adapter.initHttpServer({})
		adapter.get('/plain', (_req, ctx) => {
			adapter.reply(ctx, { ok: true })
		})
		const getAllowed = async (origin: string) =>
			(await requestWithOrigin(adapter, origin)).headers.get(
				'access-control-allow-origin'
			)

		expect(await getAllowed('https://added.test')).toBeNull()
		origins.push('https://added.test', TENANT_ORIGIN)
		expect(await getAllowed('https://added.test')).toBe('https://added.test')
		expect(await getAllowed('https://a.tenant.test')).toBe(
			'https://a.tenant.test'
		)
		origins.shift()
		expect(await getAllowed(ORIGIN)).toBeNull()
	})
})

describe('static CORS in the request layer', () => {
	function createStaticAdapter(route: (adapter: HonoAdapter) => void) {
		const adapter = new HonoAdapter()
		adapter.enableCors({ origin: ORIGIN })
		adapter.initHttpServer({})
		route(adapter)
		return adapter
	}

	test.each([
		['setHeader()', 'Origin, Accept'],
		['ctx.header()', 'Accept, Origin'],
	])('keeps Vary: Origin when the route replaces Vary through %s', async (how, vary) => {
		const adapter = createStaticAdapter(a => {
			a.get('/resource', (_req, ctx) => {
				if (how === 'setHeader()') a.setHeader(ctx, 'Vary', 'Accept')
				else ctx.header('Vary', 'Accept')
				a.reply(ctx, { ok: true })
			})
		})

		const response = await get(adapter)

		expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
		expect(response.headers.get('vary')).toBe(vary)
	})

	test('answers a preflight without a route, body type or length', async () => {
		const adapter = createStaticAdapter(() => undefined)

		const response = await preflight(adapter, '/no/route')

		expect(response.status).toBe(204)
		expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
		expect(response.headers.get('access-control-allow-headers')).toBe('x-token')
		expect(response.headers.has('content-type')).toBe(false)
		expect(response.headers.has('content-length')).toBe(false)
		await expect(response.text()).resolves.toBe('')
	})

	test('reflects the requested headers without spaces around commas', async () => {
		const adapter = createStaticAdapter(() => undefined)

		const response = await adapter.hono.request('/resource', {
			headers: {
				'access-control-request-headers': 'a, b ,  c',
				origin: ORIGIN,
			},
			method: 'OPTIONS',
		})

		expect(response.headers.get('access-control-allow-headers')).toBe('a,b,c')
	})

	test('reflects a long run of spaces in linear time', async () => {
		const adapter = createStaticAdapter(() => undefined)
		const requested = `a${' '.repeat(100_000)}b`

		const start = performance.now()
		const response = await adapter.hono.request('/resource', {
			headers: {
				'access-control-request-headers': requested,
				origin: ORIGIN,
			},
			method: 'OPTIONS',
		})

		// Splitting on `/\s*,\s*/` takes seconds for this value.
		expect(performance.now() - start).toBeLessThan(500)
		expect(response.headers.get('access-control-allow-headers')).toBe(requested)
	})

	test('puts CORS headers on the not-found response', async () => {
		const adapter = createStaticAdapter(() => undefined)

		const response = await adapter.hono.request('/missing', {
			headers: { origin: ORIGIN },
		})

		expect(response.status).toBe(404)
		expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN)
		expect(response.headers.get('vary')).toBe('Origin')
	})

	test('registers a second enableCors() call as middleware after the first', async () => {
		const adapter = new HonoAdapter()
		adapter.enableCors({ origin: ORIGIN })
		adapter.enableCors({ exposedHeaders: ['x-second'], origin: ORIGIN })
		adapter.initHttpServer({})
		adapter.get('/resource', (_req, ctx) => {
			adapter.reply(ctx, { ok: true })
		})

		const response = await get(adapter)
		const answered = await preflight(adapter, '/resource')

		expect(response.headers.get('access-control-expose-headers')).toBe(
			'x-second'
		)
		expect(response.headers.get('vary')).toBe('Origin')
		expect(answered.headers.has('access-control-expose-headers')).toBe(false)
	})

	test('keeps a static enableCors() after a dynamic one behind it', async () => {
		const adapter = new HonoAdapter()
		const origin: CustomOrigin = (_origin, callback) => callback(null, true)
		adapter.enableCors({ optionsSuccessStatus: 202, origin })
		adapter.enableCors({ optionsSuccessStatus: 201 })
		adapter.initHttpServer({})

		const response = await preflight(adapter, '/resource')

		expect(response.status).toBe(202)
	})

	test.each<[string, CorsOptions, number, string]>([
		['the default', {}, 204, 'No Content'],
		['an explicit 204', { optionsSuccessStatus: 204 }, 204, 'No Content'],
		['optionsSuccessStatus 200', { optionsSuccessStatus: 200 }, 200, ''],
	])('answers a preflight with %s status text', async (_name, options, status, statusText) => {
		const adapter = new HonoAdapter()
		adapter.enableCors({ origin: ORIGIN, ...options })
		adapter.initHttpServer({})

		const response = await preflight(adapter, '/no/route')

		expect(response.status).toBe(status)
		expect(response.statusText).toBe(statusText)
	})

	test('keeps Vary deduplicated next to repeated Set-Cookie headers', async () => {
		const adapter = createStaticAdapter(a => {
			a.get('/resource', (_req, ctx) => {
				a.appendHeader(ctx, 'Set-Cookie', 'a=1')
				a.appendHeader(ctx, 'Set-Cookie', 'b=2')
				a.appendHeader(ctx, 'Vary', 'origin, Accept')
				a.reply(ctx, 'ok')
			})
		})

		const response = await get(adapter)

		expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2'])
		expect(response.headers.get('vary')).toBe('Origin, Accept')
		await expect(response.text()).resolves.toBe('ok')
	})
})

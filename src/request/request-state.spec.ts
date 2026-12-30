import { EventEmitter } from 'node:events'
import { RequestMethod } from '@nestjs/common'
import { Hono } from 'hono'
import { HonoRequest } from 'hono/request'
import { createNodeServerRequest } from '../../tests/fixtures/node-server-request'
import { getNestHonoRequest } from '../helpers/request'
import { HonoAdapter } from '../hono-adapter'
import { getRequestState } from './request-state'

describe('request state caching', () => {
	test('reuses query, headers and state across middleware while preserving edits', async () => {
		const adapter = new HonoAdapter({ trustProxy: true })
		let firstState: ReturnType<typeof getRequestState> | undefined
		let firstHeaders: unknown
		let firstQuery: unknown
		adapter.use(async (req, ctx, next) => {
			const request = getNestHonoRequest(req)
			firstState = getRequestState(ctx, { trustProxy: true })
			firstHeaders = request.headers
			firstQuery = request.query
			if (!request.headers) throw new Error('Expected request headers')
			request.headers.changed = 'middleware'
			;(request.query as Record<string, string>).changed = 'middleware'
			await next()
			return ctx.res
		})
		adapter.get('/state/:id', (req, ctx) => {
			const request = getNestHonoRequest(req)
			expect(getRequestState(ctx, { trustProxy: true })).toBe(firstState)
			expect(request.headers).toBe(firstHeaders)
			expect(request.query).toBe(firstQuery)
			expect(request.headers?.changed).toBe('middleware')
			expect(request.query).toMatchObject({ changed: 'middleware' })
			expect(request.ip).toBe('10.0.0.1')
			return ctx.text('ok')
		})
		const response = await adapter.hono.request('/state/1?q=value', {
			headers: { 'x-forwarded-for': '203.0.113.1, 10.0.0.1' },
		})
		expect(response.status).toBe(200)
	})

	test('reads req.headers of the request itself when it is passed with other Node bindings', async () => {
		const createIncoming = (name: string) => ({
			headers: { host: 'localhost', 'x-name': name },
			httpVersionMajor: 1,
			method: 'GET',
			rawHeaders: ['Host', 'localhost', 'X-Name', name],
			url: '/headers',
		})
		const adapter = new HonoAdapter()
		// A security hook reads them before anything created Fetch headers.
		const seen: unknown[] = []
		adapter.addSecurityHook(request => {
			seen.push(getNestHonoRequest(request).headers?.['x-name'])
			return
		})
		adapter.get('/headers', (_req, ctx) => ctx.text('ok'))
		const own = createIncoming('own')

		for (const incoming of [own, createIncoming('other')])
			await adapter.hono.request(createNodeServerRequest(own), undefined, {
				incoming,
			})

		expect(seen).toEqual(['own', 'own'])
	})

	test('preserves a Nest middleware parameter mutation in the handler', async () => {
		const adapter = new HonoAdapter()
		const register = await adapter.createMiddlewareFactory(RequestMethod.GET)
		register(
			'/state/:file{.json}',
			(req: unknown, _res: unknown, next: () => void) => {
				const request = req as { params: Record<string, string> }
				request.params.file = 'changed'
				next()
			}
		)
		adapter.get('/state/:file{.json}', (req, ctx) =>
			ctx.json(getNestHonoRequest(req).params)
		)
		const response = await adapter.hono.request('/state/report.json')
		expect(response.status).toBe(200)
		await expect(response.json()).resolves.toEqual({ file: 'changed' })
	})

	test('keeps native globals inside overlapping Node handlers and after serialization throws', async () => {
		const adapter = new HonoAdapter({ runtime: 'node' })
		const nativeResponse = globalThis.Response
		const nativeRequest = globalThis.Request
		const socket = Object.assign(new EventEmitter(), {
			remoteAddress: '127.0.0.1',
		})
		const env = { incoming: { headers: {}, httpVersionMajor: 1, socket } }
		let release: () => void = () => undefined
		let enter: () => void = () => undefined
		const entered = new Promise<void>(resolve => {
			enter = resolve
		})
		const released = new Promise<void>(resolve => {
			release = resolve
		})
		const observed: boolean[] = []
		const observe = () =>
			observed.push(
				globalThis.Response === nativeResponse,
				globalThis.Request === nativeRequest
			)
		adapter.get('/await', async (_req, ctx) => {
			observe()
			enter()
			await released
			observe()
			adapter.reply(ctx, { ok: true })
			observe()
		})
		adapter.get('/throw', (_req, ctx) => {
			observe()
			expect(() => adapter.reply(ctx, { invalid: 1n })).toThrow()
			observe()
			return ctx.text('caught')
		})
		observe()
		const pending = adapter.hono.request('/await', {}, env)
		try {
			await entered
			expect((await adapter.hono.request('/throw', {}, env)).status).toBe(200)
			observe()
		} finally {
			release()
		}
		expect((await pending).status).toBe(200)
		expect(observed).toEqual(new Array(14).fill(true))
		expect(globalThis.Response).toBe(nativeResponse)
	})
})

describe('req.params of routes without params', () => {
	afterEach(() => {
		vi.restoreAllMocks()
	})

	test('contains the params of a parent mount prefix in routes and Nest middleware', async () => {
		const adapter = new HonoAdapter()
		const seen: unknown[] = []
		const register = await adapter.createMiddlewareFactory(RequestMethod.GET)
		register('/items', (req: unknown, _res: unknown, next: () => void) => {
			seen.push({ ...(req as { params: object }).params })
			next()
		})
		adapter.get('/items', (req, ctx) =>
			ctx.json(getNestHonoRequest(req).params)
		)
		adapter.get('/plain', (req, ctx) =>
			ctx.json(getNestHonoRequest(req).params)
		)
		const parent = new Hono()
		parent.route('/:tenant', adapter.hono)

		const items = await parent.request('/acme/items')
		const plain = await parent.request('/acme/plain')

		await expect(items.json()).resolves.toEqual({ tenant: 'acme' })
		await expect(plain.json()).resolves.toEqual({ tenant: 'acme' })
		expect(seen).toEqual([{ tenant: 'acme' }])
	})

	test('contains the mount prefix params in adapter.use() middleware', async () => {
		const adapter = new HonoAdapter()
		const seen: unknown[] = []
		adapter.use(async (req, ctx, next) => {
			seen.push({ ...getNestHonoRequest(req).params })
			await next()
			return ctx.res
		})
		adapter.get('/items', (_req, ctx) => ctx.text('ok'))
		const parent = new Hono()
		parent.route('/:tenant', adapter.hono)

		await parent.request('/acme/items')

		expect(seen).toEqual([{ tenant: 'acme' }])
	})

	test('contains the mount prefix param when the request equals another optional path', async () => {
		const adapter = new HonoAdapter()
		adapter.get('{/a}/b', (req, ctx) =>
			ctx.json(getNestHonoRequest(req).params)
		)
		const parent = new Hono()
		parent.route('/:tenant', adapter.hono)

		const response = await parent.request('/a/b')

		await expect(response.json()).resolves.toEqual({ tenant: 'a' })
	})

	test('stays empty without asking Hono when the app is not mounted', async () => {
		const paramSpy = vi.spyOn(HonoRequest.prototype, 'param')
		const adapter = new HonoAdapter()
		const register = await adapter.createMiddlewareFactory(RequestMethod.GET)
		register('/items', (_req: unknown, _res: unknown, next: () => void) =>
			next()
		)
		adapter.get('/plain', (req, ctx) =>
			ctx.json(getNestHonoRequest(req).params)
		)
		adapter.get('/items', (_req, ctx) => ctx.text('ok'))

		const plain = await adapter.hono.request('/plain')

		await expect(plain.json()).resolves.toEqual({})
		expect(paramSpy).not.toHaveBeenCalled()
	})
})

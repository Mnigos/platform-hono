import { Logger } from '@nestjs/common'
import type { MiddlewareHandler } from 'hono'
import { HonoAdapter } from '../hono-adapter'
import { getNestRequest } from './nest-request'

beforeEach(() => {
	vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
	vi.restoreAllMocks()
})

interface NestFields {
	ip?: string
	query: Record<string, string | string[]>
}

function createAdapter(middleware: MiddlewareHandler) {
	const adapter = new HonoAdapter({ trustProxy: true })
	adapter.initHttpServer({})
	adapter.hono.use('/next', middleware)
	let seen: unknown
	adapter.get('/next', (req, ctx) => {
		const nestRequest = req as unknown as NestFields
		seen = { ip: nestRequest.ip, query: { ...nestRequest.query } }
		adapter.reply(ctx, {})
	})
	return { adapter, getSeen: () => seen }
}

function request(adapter: HonoAdapter) {
	return adapter.hono.request('/next?from=original', {
		headers: { 'x-forwarded-for': '203.0.113.7' },
	})
}

const replacement = () =>
	new Request('http://localhost/next?from=replacement', {
		headers: { 'x-forwarded-for': '198.51.100.9' },
	})

describe('a replaced ctx.req.raw', () => {
	test('computes req.query and req.ip again from the replacement', async () => {
		let before: unknown
		const { adapter, getSeen } = createAdapter(async (ctx, next) => {
			const nestRequest = getNestRequest(ctx.req) as unknown as NestFields
			before = { ip: nestRequest.ip, query: { ...nestRequest.query } }
			ctx.req.raw = replacement()
			await next()
		})

		await request(adapter)

		expect(before).toEqual({
			ip: '203.0.113.7',
			query: { from: 'original' },
		})
		expect(getSeen()).toEqual({
			ip: '198.51.100.9',
			query: { from: 'replacement' },
		})
	})

	test('keeps req.query and req.ip that middleware assigned', async () => {
		const { adapter, getSeen } = createAdapter(async (ctx, next) => {
			const nestRequest = getNestRequest(ctx.req) as unknown as NestFields
			nestRequest.query = { assigned: 'yes' }
			nestRequest.ip = '10.0.0.1'
			ctx.req.raw = replacement()
			await next()
		})

		await request(adapter)

		expect(getSeen()).toEqual({ ip: '10.0.0.1', query: { assigned: 'yes' } })
	})
})

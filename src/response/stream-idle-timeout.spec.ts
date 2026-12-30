import type { PassThrough } from 'node:stream'
import { Logger } from '@nestjs/common'
import type { Context } from 'hono'
import { setBunIdleTimeout } from '../helpers/bun-server'
import { getNestHonoRequest } from '../helpers/request'
import { HonoAdapter } from '../hono-adapter'

interface HookResponse {
	setHeader(name: string, value: string): unknown
}

interface SseContext extends Context {
	raw: PassThrough & { writeHead(statusCode: number): PassThrough }
}

const IDLE_TIMEOUT = 30
const ORIGIN = 'https://example.com'

beforeEach(() => {
	vi.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined)
})

afterEach(() => {
	vi.restoreAllMocks()
})

function createBunAdapter() {
	const bunServer = {
		requestIP: () => null,
		timeout: vi.fn<(request: Request, seconds: number) => void>(),
	}
	setBunIdleTimeout(bunServer, IDLE_TIMEOUT)
	const adapter = new HonoAdapter()
	return { adapter, bunServer }
}

/** A stream that sends `first` and stays open until `finish()`. */
function createOpenStream(first: string) {
	const cancel = vi.fn()
	let finish: () => void = () => undefined
	const stream = new ReadableStream<string>({
		cancel,
		start(controller) {
			controller.enqueue(first)
			finish = () => controller.close()
		},
	})
	return { cancel, finish: () => finish(), stream }
}

async function readChunk(reader: ReturnType<typeof getReader>) {
	const { value } = await reader.read()
	return new TextDecoder().decode(value)
}

function getReader(response: Response) {
	if (!response.body) throw new Error('Response has no body')
	return response.body.getReader()
}

describe('Bun idle timeout of streamed replies', () => {
	test('targets the served request without creating the lazy copy of a parsed body', async () => {
		const { adapter, bunServer } = createBunAdapter()
		adapter.initHttpServer({})
		const request = new Request('http://localhost/echo', {
			body: JSON.stringify({ name: 'bun' }),
			headers: { 'content-type': 'application/json' },
			method: 'POST',
		})
		let honoRequest: Context['req'] | undefined
		adapter.post('/echo', async (req, ctx) => {
			honoRequest = ctx.req
			const { body } = getNestHonoRequest(req)
			await adapter.reply(
				ctx,
				new ReadableStream<string>({
					start(controller) {
						controller.enqueue((body as { name: string }).name)
						controller.close()
					},
				})
			)
		})

		const response = await adapter.hono.request(request, undefined, bunServer)

		await expect(response.text()).resolves.toBe('bun')
		expect(bunServer.timeout.mock.calls.map(([, value]) => value)).toEqual([
			0,
			IDLE_TIMEOUT,
		])
		for (const [target] of bunServer.timeout.mock.calls)
			expect(target).toBe(request)
		// Still the accessor: nothing read `ctx.req.raw` after the parser.
		expect(Object.getOwnPropertyDescriptor(honoRequest, 'raw')?.get).toBeTypeOf(
			'function'
		)
	})

	test('lifts once for a body moved to copies with other headers', async () => {
		const { adapter, bunServer } = createBunAdapter()
		adapter.addSecurityHook((_request, response: HookResponse) => {
			response.setHeader('x-frame-options', 'DENY')
		})
		adapter.enableCors({ origin: ORIGIN })
		adapter.initHttpServer({})
		const { cancel, finish, stream } = createOpenStream('first')
		adapter.get('/stream', async (_req, ctx) => {
			await adapter.reply(
				ctx,
				new Response(stream, { headers: { vary: 'Accept' } })
			)
			adapter.setHeader(ctx, 'x-late', 'yes')
			adapter.setHeader(ctx, 'vary', 'Cookie')
		})

		const response = await adapter.hono.request(
			'/stream',
			{ headers: { origin: ORIGIN } },
			bunServer
		)

		expect(bunServer.timeout).not.toHaveBeenCalled()
		expect(response.headers.get('x-frame-options')).toBe('DENY')
		expect(response.headers.get('x-late')).toBe('yes')
		expect(response.headers.get('vary')).toBe('Cookie, Origin')

		const reader = getReader(response)
		await expect(readChunk(reader)).resolves.toBe('first')
		expect(bunServer.timeout.mock.calls).toEqual([[expect.any(Request), 0]])

		finish()
		await expect(reader.read()).resolves.toMatchObject({ done: true })
		expect(cancel).not.toHaveBeenCalled()
		expect(bunServer.timeout.mock.calls).toEqual([
			[expect.any(Request), 0],
			[expect.any(Request), IDLE_TIMEOUT],
		])
	})

	test('lifts only for the stream that replaced an unread one', async () => {
		const { adapter, bunServer } = createBunAdapter()
		adapter.initHttpServer({})
		const replaced = createOpenStream('replaced')
		const sent = createOpenStream('sent')
		adapter.get('/stream', async (_req, ctx) => {
			await adapter.reply(ctx, replaced.stream)
			await adapter.reply(ctx, sent.stream)
		})

		const response = await adapter.hono.request('/stream', {}, bunServer)

		expect(replaced.cancel).toHaveBeenCalledOnce()
		expect(bunServer.timeout).not.toHaveBeenCalled()

		const reader = getReader(response)
		await expect(readChunk(reader)).resolves.toBe('sent')
		expect(bunServer.timeout.mock.calls).toEqual([[expect.any(Request), 0]])
		await reader.cancel()
		expect(bunServer.timeout).toHaveBeenLastCalledWith(
			expect.any(Request),
			IDLE_TIMEOUT
		)
	})

	test('stays lifted for a stream that replaced an SSE stream when the SSE stream closes', async () => {
		const { adapter, bunServer } = createBunAdapter()
		adapter.initHttpServer({})
		const sent = createOpenStream('sent')
		const sseClosed = vi.fn()
		adapter.hono.use('/events', async (ctx, next) => {
			await next()
			await adapter.reply(ctx, sent.stream)
		})
		adapter.get('/events', (_req, ctx) => {
			const sse = (ctx as SseContext).raw
			sse.writeHead(200)
			sse.once('close', sseClosed)
		})

		const response = await adapter.hono.request('/events', {}, bunServer)
		const reader = getReader(response)

		await expect(readChunk(reader)).resolves.toBe('sent')
		await expect.poll(() => sseClosed.mock.calls.length).toBe(1)
		expect(bunServer.timeout).toHaveBeenLastCalledWith(expect.any(Request), 0)

		await reader.cancel()
		expect(bunServer.timeout).toHaveBeenLastCalledWith(
			expect.any(Request),
			IDLE_TIMEOUT
		)
	})

	test('keeps the timeout for a HEAD request to a streamed route', async () => {
		const { adapter, bunServer } = createBunAdapter()
		adapter.initHttpServer({})
		const { cancel, stream } = createOpenStream('first')
		adapter.get('/stream', async (_req, ctx) => {
			await adapter.reply(ctx, stream)
		})

		const response = await adapter.hono.request(
			'/stream',
			{ method: 'HEAD' },
			bunServer
		)

		expect(response.body).toBeNull()
		expect(cancel).toHaveBeenCalledOnce()
		expect(bunServer.timeout).not.toHaveBeenCalled()
	})
})
